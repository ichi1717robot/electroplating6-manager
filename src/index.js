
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

      if (!signature || !env.LINE_CHANNEL_SECRET || !env.LINE_CHANNEL_ACCESS_TOKEN) {
        return new Response("Missing configuration", { status: 500 });
      }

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
          await reply(event.replyToken, `你的 LINE User ID：\n${operator}`);
        }

        // 我的身分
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
            "承接 任務編號：承接任務\n" +
            "我的任務：查詢自己處理中的任務\n" +
            "完成：回報任務完成\n\n" +
            "批次新增任務：\n" +
            "批次新增任務\n" +
            "1. 設備點檢\n" +
            "2. 產出確認\n\n" +
            "指定負責人：\n" +
            "批次新增任務 夜班 莫堡安\n" +
            "1. 設備點檢\n" +
            "2. 產出確認"
          );
        }

        // 我的任務
        else if (message === "我的任務") {
          const member = await env.DB.prepare(
            `SELECT display_name, role
             FROM members
             WHERE line_user_id = ? AND active = 1`
          ).bind(operator).first();

          if (!member || member.role !== "組長") {
            await reply(event.replyToken, "只有已登記的組長可以查詢此功能。");
            continue;
          }

          const result = await env.DB.prepare(
            `SELECT id, title, status, shift
             FROM tasks
             WHERE accepted_by = ?
               AND status = '處理中'
             ORDER BY id DESC`
          ).bind(operator).all();

          const tasks = result.results || [];

          if (tasks.length === 0) {
            await reply(event.replyToken, "目前沒有由你處理中的任務。");
          } else {
            const output = tasks.map(task =>
              `#${task.id} ${task.title}\n狀態：${task.status}\n班別：${task.shift || "不限"}`
            );

            await reply(
              event.replyToken,
              "【我的處理中任務】\n\n" + output.join("\n\n")
            );
          }
        }

        // 完成任務
        else if (message === "完成") {
          const member = await env.DB.prepare(
            `SELECT display_name, role
             FROM members
             WHERE line_user_id = ? AND active = 1`
          ).bind(operator).first();

          if (!member || member.role !== "組長") {
            await reply(event.replyToken, "只有已登記的組長可以回報完成。");
            continue;
          }

          const result = await env.DB.prepare(
            `SELECT id, title
             FROM tasks
             WHERE accepted_by = ?
               AND status = '處理中'
             ORDER BY id DESC`
          ).bind(operator).all();

          const tasks = result.results || [];

          if (tasks.length === 0) {
            await reply(event.replyToken, "目前沒有你可以回報完成的處理中任務。");
            continue;
          }

          if (tasks.length > 1) {
            const output = tasks.map(task =>
              `#${task.id} ${task.title}`
            );

            await reply(
              event.replyToken,
              "你目前有多筆處理中任務，請先確認要回報哪一筆：\n\n" +
              output.join("\n\n") +
              "\n\n請先使用「我的任務」確認。"
            );
            continue;
          }

          const task = tasks[0];

          const updateResult = await env.DB.prepare(
            `UPDATE tasks
             SET status = '待主管確認',
                 completion_note = '完成',
                 completed_at = CURRENT_TIMESTAMP
             WHERE id = ?
               AND accepted_by = ?
               AND status = '處理中'`
          ).bind(task.id, operator).run();

          if (updateResult.meta.changes !== 1) {
            await reply(event.replyToken, "回報失敗，請重新查詢任務狀態。");
            continue;
          }

          await env.DB.prepare(
            `INSERT INTO task_logs
             (task_id, operator, action, detail)
             VALUES (?, ?, ?, ?)`
          ).bind(
            task.id,
            member.display_name,
            "完成回報",
            "組長回覆完成，等待主管確認。"
          ).run();

          await reply(
            event.replyToken,
            `【完成回報成功】\n\n` +
            `任務編號：#${task.id}\n` +
            `任務內容：${task.title}\n` +
            `回報人：${member.display_name}\n` +
            `目前狀態：待主管確認`
          );
        }

        // 承接任務
        else if (/^承接\s+\d+$/.test(message)) {
          const member = await env.DB.prepare(
            `SELECT line_user_id, display_name, role, shift
             FROM members
             WHERE line_user_id = ?
               AND active = 1
               AND role = '組長'`
          ).bind(operator).first();

          if (!member) {
            await reply(event.replyToken, "權限不足：只有已登記且啟用的組長可以承接任務。");
            continue;
          }

          const taskId = Number(message.split(/\s+/)[1]);

          const task = await env.DB.prepare(
            `SELECT id, title, status, assignee, shift
             FROM tasks
             WHERE id = ?`
          ).bind(taskId).first();

          if (!task) {
            await reply(event.replyToken, `找不到任務編號 #${taskId}。`);
            continue;
          }

          if (task.status !== "待承接" && task.status !== "待接收") {
            await reply(
              event.replyToken,
              `任務 #${taskId} 目前狀態為「${task.status}」，無法承接。`
            );
            continue;
          }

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
              `任務 #${taskId} 承接失敗，可能已由其他組長承接。`
            );
            continue;
          }

          // 將原指定負責人的 LINE ID 轉換為姓名
          let originalAssignee = "自由承接";

          if (task.assignee) {
            const assignedMember = await env.DB.prepare(
              `SELECT display_name
               FROM members
               WHERE line_user_id = ?`
            ).bind(task.assignee).first();

            originalAssignee = assignedMember
              ? assignedMember.display_name
              : "未登記人員";
          }

          await env.DB.prepare(
            `INSERT INTO task_logs
             (task_id, operator, action, detail)
             VALUES (?, ?, ?, ?)`
          ).bind(
            taskId,
            member.display_name,
            "承接任務",
            `由 ${member.display_name}（${member.shift || "班別未設定"}）承接任務；原指定負責人：${originalAssignee}`
          ).run();

          await reply(
            event.replyToken,
            `【任務承接成功】\n\n` +
            `任務編號：#${taskId}\n` +
            `任務內容：${task.title}\n` +
            `原指定負責人：${originalAssignee}\n` +
            `實際承接人：${member.display_name}\n` +
            `承接班別：${member.shift || "未設定"}\n` +
            `目前狀態：處理中`
          );
        }

        // 批次新增任務
        else if (message.startsWith("批次新增任務")) {
          const lines = message.split("\n");
          const header = lines.shift().trim();

          const match = header.match(
            /^批次新增任務(?:\s+(日班|夜班)\s+(.+))?$/
          );

          if (!match) {
            await reply(event.replyToken, "格式錯誤，請使用：批次新增任務 夜班 莫堡安");
            continue;
          }

          const shift = match[1] || null;
          const assigneeName = match[2]?.trim() || null;

          const titles = lines
            .map(line =>
              line.replace(/^\s*(?:\d+[.、．)]\s*|[-•]\s*)/, "").trim()
            )
            .filter(Boolean);

          if (titles.length === 0 || titles.length > 20) {
            await reply(event.replyToken, "請輸入1至20筆任務，每行一筆。");
            continue;
          }

          let assignee = null;
          let status = "待承接";

          if (assigneeName) {
            const assignedMember = await env.DB.prepare(
              `SELECT line_user_id
               FROM members
               WHERE display_name = ?
                 AND shift = ?
                 AND role = '組長'
                 AND active = 1`
            ).bind(assigneeName, shift).first();

            if (!assignedMember) {
              await reply(
                event.replyToken,
                `找不到有效的組長：${assigneeName}\n班別：${shift}`
              );
              continue;
            }

            assignee = assignedMember.line_user_id;
            status = "待接收";
          }

          const statements = titles.map(title =>
            env.DB.prepare(
              `INSERT INTO tasks
               (title, assigned_by, assignee, shift, status)
               VALUES (?, ?, ?, ?, ?)`
            ).bind(title, operator, assignee, shift, status)
          );

          const results = await env.DB.batch(statements);

          const output = titles.map((title, index) =>
            `#${results[index]?.meta?.last_row_id ?? "已建立"} ${title}`
          );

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
            `任務建立成功！\n編號：${result.meta.last_row_id}\n內容：${title}\n狀態：待承接`
          );
        }

        // 查詢未結案任務
        else if (message === "任務列表") {
          const result = await env.DB.prepare(
            `SELECT id, title, status, deadline, shift, assignee
             FROM tasks
             WHERE status != '已結案'
             ORDER BY id DESC
             LIMIT 20`
          ).all();

          const tasks = result.results || [];

          if (tasks.length === 0) {
            await reply(event.replyToken, "目前沒有未結案任務。");
          } else {
            const output = [];

            for (const task of tasks) {
              let assignedName = "自由承接";

              if (task.assignee) {
                const assignedMember = await env.DB.prepare(
                  `SELECT display_name
                   FROM members
                   WHERE line_user_id = ?`
                ).bind(task.assignee).first();

                assignedName = assignedMember
                  ? assignedMember.display_name
                  : "未登記人員";
              }

              output.push(
                `#${task.id} ${task.title}\n` +
                `狀態：${task.status}\n` +
                `班別：${task.shift || "不限"}\n` +
                `原指定負責人：${assignedName}\n` +
                `期限：${task.deadline || "未設定"}`
              );
            }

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
