
export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return new Response("電鍍六課管理中心運作中！");
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    try {
      const body = await request.text();
      const signature = request.headers.get("x-line-signature");

      if (
        !signature ||
        !env.LINE_CHANNEL_SECRET ||
        !env.LINE_CHANNEL_ACCESS_TOKEN
      ) {
        return new Response("Missing configuration", { status: 500 });
      }

      // LINE Webhook 簽章驗證
      const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(env.LINE_CHANNEL_SECRET),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
      );

      const digest = await crypto.subtle.sign(
        "HMAC",
        key,
        new TextEncoder().encode(body)
      );

      const expected = btoa(
        String.fromCharCode(...new Uint8Array(digest))
      );

      if (signature !== expected) {
        return new Response("Invalid signature", { status: 401 });
      }

      const data = JSON.parse(body);

      // LINE 回覆
      async function reply(replyToken, message) {
        const result = await fetch(
          "https://api.line.me/v2/bot/message/reply",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`
            },
            body: JSON.stringify({
              replyToken,
              messages: [{ type: "text", text: message }]
            })
          }
        );

        if (!result.ok) {
          console.error("LINE reply error:", await result.text());
        }
      }

      for (const event of data.events || []) {
        if (
          event.type !== "message" ||
          event.message?.type !== "text" ||
          !event.replyToken
        ) continue;

        const message = event.message.text.trim();
        const operator = event.source?.userId || "未知使用者";

        // 我的 LINE ID
        if (message === "我的ID") {
          await reply(
            event.replyToken,
            `你的 LINE User ID：\n${operator}`
          );
        }

        // 查詢我的身分
        else if (message === "我的身分") {
          const member = await env.DB.prepare(
            `SELECT display_name, role, shift
             FROM members
             WHERE line_user_id = ? AND active = 1`
          ).bind(operator).first();

          if (!member) {
            await reply(event.replyToken, "尚未登記管理人員身分。");
          } else {
            await reply(
              event.replyToken,
              `【管理人員身分】\n姓名：${member.display_name}\n職務：${member.role}\n班別：${member.shift}`
            );
          }
        }

        // 使用說明
        else if (message === "任務說明") {
          await reply(
            event.replyToken,
            "【電鍍六課管理中心】\n\n" +
            "我的ID：查詢 LINE ID\n" +
            "我的身分：查詢管理身分\n" +
            "新增任務 任務內容：單筆新增\n" +
            "任務列表：查詢未結案任務\n" +
            "承接 任務編號：承接任務\n\n" +
            "批次新增任務：\n" +
            "批次新增任務\n" +
            "1. 設備點檢\n" +
            "2. 產出確認\n\n" +
            "指定負責人：\n" +
            "批次新增任務 日班 林奕圻\n" +
            "1. 設備點檢\n" +
            "2. 產出確認"
          );
        }

        // 承接任務
        else if (/^承接\s+\d+$/.test(message)) {
          if (!env.DB) {
            await reply(event.replyToken, "資料庫尚未連接。");
            continue;
          }

          // 確認操作人員是已登記的有效組長
          const member = await env.DB.prepare(
            `SELECT line_user_id, display_name, role, shift
             FROM members
             WHERE line_user_id = ?
               AND active = 1
               AND role = '組長'`
          ).bind(operator).first();

          if (!member) {
            await reply(
              event.replyToken,
              "權限不足：只有已登記且啟用的組長可以承接任務。"
            );
            continue;
          }

          const taskId = Number(message.split(/\s+/)[1]);

          // 先確認任務存在
          const task = await env.DB.prepare(
            `SELECT id, title, status, assignee, shift
             FROM tasks
             WHERE id = ?`
          ).bind(taskId).first();

          if (!task) {
            await reply(
              event.replyToken,
              `找不到任務編號 #${taskId}。`
            );
            continue;
          }

          if (
            task.status !== "待承接" &&
            task.status !== "待接收"
          ) {
            await reply(
              event.replyToken,
              `任務 #${taskId} 目前狀態為「${task.status}」，無法承接。\n可能已由其他組長承接。`
            );
            continue;
          }

          // 條件式更新，避免多人同時承接成功
          const updateResult = await env.DB.prepare(
            `UPDATE tasks
             SET accepted_by = ?,
                 accepted_at = CURRENT_TIMESTAMP,
                 status = '處理中'
             WHERE id = ?
               AND status IN ('待承接', '待接收')
               AND accepted_by IS NULL`
          ).bind(operator, taskId).run();

          if (updateResult.meta.changes !== 1) {
            await reply(
              event.replyToken,
              `任務 #${taskId} 承接失敗。\n可能已經被其他組長承接，請重新查詢任務列表。`
            );
            continue;
          }

          // 寫入任務操作紀錄
          await env.DB.prepare(
            `INSERT INTO task_logs
             (task_id, operator, action, detail)
             VALUES (?, ?, ?, ?)`
          ).bind(
            taskId,
            member.display_name,
            "承接任務",
            `由 ${member.display_name}（${member.shift || "班別未設定"}）承接任務；原指定負責人：${task.assignee || "自由承接"}`
          ).run();

          await reply(
            event.replyToken,
            `【任務承接成功】\n\n` +
            `任務編號：#${taskId}\n` +
            `任務內容：${task.title}\n` +
            `原指定負責人：${task.assignee || "自由承接"}\n` +
            `實際承接人：${member.display_name}\n` +
            `承接班別：${member.shift || "未設定"}\n` +
            `目前狀態：處理中`
          );
        }

        // 批次新增任務
        else if (message.startsWith("批次新增任務")) {
          if (!env.DB) {
            await reply(event.replyToken, "資料庫尚未連接。");
            continue;
          }

          const lines = message.split("\n");
          const header = lines.shift().trim();

          const match = header.match(
            /^批次新增任務(?:\s+(日班|夜班)\s+(.+))?$/
          );

          if (!match) {
            await reply(
              event.replyToken,
              "格式錯誤。\n請使用：批次新增任務 日班 林奕圻"
            );
            continue;
          }

          const shift = match[1] || null;
          const assigneeName = match[2]?.trim() || null;

          const titles = lines
            .map(line =>
              line.replace(/^\s*(?:\d+[.、．)]\s*|[-•]\s*)/, "").trim()
            )
            .filter(Boolean);

          if (titles.length === 0) {
            await reply(
              event.replyToken,
              "請在下一行開始輸入任務，每行一筆。"
            );
            continue;
          }

          if (titles.length > 20) {
            await reply(
              event.replyToken,
              "單次最多建立20筆任務，請分批輸入。"
            );
            continue;
          }

          let assignee = null;
          let status = "待承接";

          if (assigneeName) {
            const member = await env.DB.prepare(
              `SELECT line_user_id, display_name, shift
               FROM members
               WHERE display_name = ?
                 AND shift = ?
                 AND role = '組長'
                 AND active = 1`
            ).bind(assigneeName, shift).first();

            if (!member) {
              await reply(
                event.replyToken,
                `找不到有效的組長：${assigneeName}\n班別：${shift}\n請確認 members 資料。`
              );
              continue;
            }

            assignee = member.line_user_id;
            status = "待接收";
          }

          const statements = titles.map(title =>
            env.DB.prepare(
              `INSERT INTO tasks
               (title, assigned_by, assignee, shift, status)
               VALUES (?, ?, ?, ?, ?)`
            ).bind(
              title,
              operator,
              assignee,
              shift,
              status
            )
          );

          const results = await env.DB.batch(statements);

          const output = titles.map((title, index) => {
            const id = results[index]?.meta?.last_row_id;
            return `#${id ?? "已建立"} ${title}`;
          });

          await reply(
            event.replyToken,
            `【批次任務建立成功】\n\n` +
            `建立數量：${titles.length}筆\n` +
            `負責班別：${shift || "不限"}\n` +
            `負責人：${assigneeName || "自由承接"}\n` +
            `狀態：${status}\n\n` +
            output.join("\n")
          );
        }

        // 單筆新增任務
        else if (message.startsWith("新增任務 ")) {
          if (!env.DB) {
            await reply(event.replyToken, "資料庫尚未連接。");
            continue;
          }

          const title = message.slice(5).trim();

          if (!title) {
            await reply(event.replyToken, "請輸入任務內容。");
            continue;
          }

          const result = await env.DB.prepare(
            `INSERT INTO tasks (title, assigned_by, status)
             VALUES (?, ?, '待承接')`
          ).bind(title, operator).run();

          await reply(
            event.replyToken,
            `任務建立成功！\n` +
            `編號：${result.meta.last_row_id}\n` +
            `內容：${title}\n` +
            `狀態：待承接`
          );
        }

        // 查詢未結案任務
        else if (message === "任務列表") {
          if (!env.DB) {
            await reply(event.replyToken, "資料庫尚未連接。");
            continue;
          }

          const result = await env.DB.prepare(
            `SELECT id, title, status, deadline, shift
             FROM tasks
             WHERE status != '已結案'
             ORDER BY id DESC
             LIMIT 20`
          ).all();

          const tasks = result.results || [];

          if (tasks.length === 0) {
            await reply(event.replyToken, "目前沒有未結案任務。");
          } else {
            const output = tasks.map(task =>
              `#${task.id} ${task.title}\n` +
              `狀態：${task.status}\n` +
              `班別：${task.shift || "不限"}\n` +
              `期限：${task.deadline || "未設定"}`
            );

            await reply(
              event.replyToken,
              "【未結案任務】\n\n" + output.join("\n\n")
            );
          }
        }
      }

      return new Response("OK");

    } catch (error) {
      console.error("Webhook error:", error);
      return new Response("Internal Server Error", { status: 500 });
    }
  }
};
