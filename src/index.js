

const FIXED_TASKS = [
  "DVCP4 點檢確認",
  "DVCP5 點檢確認",
  "十六軸一線點檢確認",
  "八軸二線點檢確認",
  "柯茂蝕薄銅點檢確認"
];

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
        !env.LINE_CHANNEL_ACCESS_TOKEN ||
        !env.DB
      ) {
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

      async function reply(token, message) {
        const result = await fetch(
          "https://api.line.me/v2/bot/message/reply",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`
            },
            body: JSON.stringify({
              replyToken: token,
              messages: [{ type: "text", text: message }]
            })
          }
        );

        if (!result.ok) {
          console.error("LINE reply error:", await result.text());
        }
      }

      async function pushGroup(message) {
        const setting = await env.DB.prepare(
          `SELECT setting_value
           FROM bot_settings
           WHERE setting_key = 'line_group_id'`
        ).first();

        if (!setting?.setting_value) {
          console.error("尚未記錄 LINE 管理群組 ID。");
          return;
        }

        const result = await fetch(
          "https://api.line.me/v2/bot/message/push",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`
            },
            body: JSON.stringify({
              to: setting.setting_value,
              messages: [{ type: "text", text: message }]
            })
          }
        );

        if (!result.ok) {
          console.error("LINE push error:", await result.text());
        }
      }

      async function getMember(userId) {
        return await env.DB.prepare(
          `SELECT line_user_id, display_name, role, shift
           FROM members
           WHERE line_user_id = ? AND active = 1`
        ).bind(userId).first();
      }

      async function addLog(taskId, name, action, detail) {
        await env.DB.prepare(
          `INSERT INTO task_logs
           (task_id, operator, action, detail)
           VALUES (?, ?, ?, ?)`
        ).bind(taskId, name, action, detail).run();
      }

      async function getAssigneeName(userId) {
        if (!userId) return "自由承接";

        const member = await env.DB.prepare(
          `SELECT display_name
           FROM members
           WHERE line_user_id = ?`
        ).bind(userId).first();

        return member?.display_name || "未登記人員";
      }

      for (const event of data.events || []) {
        if (
          event.type !== "message" ||
          event.message?.type !== "text" ||
          !event.replyToken
        ) continue;

        const message = event.message.text.trim();
        const operator = event.source?.userId || "未知使用者";
        const token = event.replyToken;

        // 自動記錄管理群組 ID
        if (
          event.source?.type === "group" &&
          event.source.groupId
        ) {
          await env.DB.prepare(
            `INSERT INTO bot_settings
             (setting_key, setting_value)
             VALUES ('line_group_id', ?)
             ON CONFLICT(setting_key)
             DO UPDATE SET
               setting_value = excluded.setting_value,
               updated_at = CURRENT_TIMESTAMP`
          ).bind(event.source.groupId).run();
        }

        // 我的ID
        if (message === "我的ID") {
          await reply(token, `你的 LINE User ID：\n${operator}`);
          continue;
        }

        // 我的身分
        if (message === "我的身分") {
          const member = await getMember(operator);

          await reply(
            token,
            member
              ? `【管理人員身分】\n姓名：${member.display_name}\n職務：${member.role}\n班別：${member.shift || "未設定"}`
              : "尚未登記管理人員身分。"
          );
          continue;
        }

        // 任務說明
        if (message === "任務說明") {
          await reply(
            token,
            "【電鍍六課管理中心】\n\n" +
            "我的ID：查詢 LINE ID\n" +
            "我的身分：查詢管理身分\n" +
            "新增任務 任務內容：單筆新增\n" +
            "新增任務 夜班 莫堡安：指定負責人\n" +
            "任務列表：查詢未結案任務\n" +
            "承接 任務編號：承接任務\n" +
            "我的任務：查詢處理中任務\n" +
            "完成：回報任務完成\n" +
            "批次新增任務：批次新增\n" +
            "批次新增任務 夜班 莫堡安：指定批次負責人\n\n" +
            "系統規則：任務發布30分鐘無人承接，將自動強制派工。"
          );
          continue;
        }

        // 我的任務
        if (message === "我的任務") {
          const member = await getMember(operator);

          if (!member || member.role !== "組長") {
            await reply(token, "只有已登記的組長可以查詢此功能。");
            continue;
          }

          const result = await env.DB.prepare(
            `SELECT id, title, status, shift
             FROM tasks
             WHERE accepted_by = ? AND status = '處理中'
             ORDER BY id DESC`
          ).bind(operator).all();

          const tasks = result.results || [];

          await reply(
            token,
            tasks.length
              ? "【我的處理中任務】\n\n" +
                tasks.map(t =>
                  `#${t.id} ${t.title}\n狀態：${t.status}\n班別：${t.shift || "不限"}`
                ).join("\n\n")
              : "目前沒有由你處理中的任務。"
          );
          continue;
        }

        // 完成回報
        if (message === "完成") {
          const member = await getMember(operator);

          if (!member || member.role !== "組長") {
            await reply(token, "只有已登記的組長可以回報完成。");
            continue;
          }

          const result = await env.DB.prepare(
            `SELECT id, title
             FROM tasks
             WHERE accepted_by = ? AND status = '處理中'
             ORDER BY id DESC`
          ).bind(operator).all();

          const tasks = result.results || [];

          if (tasks.length === 0) {
            await reply(token, "目前沒有你可以回報完成的處理中任務。");
            continue;
          }

          if (tasks.length > 1) {
            await reply(token, "你目前有多筆處理中任務，請先使用「我的任務」確認。");
            continue;
          }

          const task = tasks[0];

          const update = await env.DB.prepare(
            `UPDATE tasks
             SET status = '待主管確認',
                 completion_note = '完成',
                 completed_at = CURRENT_TIMESTAMP
             WHERE id = ?
               AND accepted_by = ?
               AND status = '處理中'`
          ).bind(task.id, operator).run();

          if (update.meta.changes !== 1) {
            await reply(token, "回報失敗，請重新查詢任務狀態。");
            continue;
          }

          await addLog(
            task.id,
            member.display_name,
            "完成回報",
            "組長回覆完成，等待主管確認。"
          );

          await reply(
            token,
            `【完成回報成功】\n\n` +
            `任務編號：#${task.id}\n` +
            `任務內容：${task.title}\n` +
            `回報人：${member.display_name}\n` +
            `目前狀態：待主管確認`
          );
          continue;
        }

        // 承接任務
        if (/^承接\s+\d+$/.test(message)) {
          const member = await getMember(operator);

          if (!member || member.role !== "組長") {
            await reply(token, "權限不足：只有已登記且啟用的組長可以承接任務。");
            continue;
          }

          const taskId = Number(message.split(/\s+/)[1]);

          const task = await env.DB.prepare(
            `SELECT id, title, status, assignee, shift
             FROM tasks WHERE id = ?`
          ).bind(taskId).first();

          if (!task) {
            await reply(token, `找不到任務編號 #${taskId}。`);
            continue;
          }

          if (!["待承接", "待接收"].includes(task.status)) {
            await reply(token, `任務 #${taskId} 目前狀態為「${task.status}」，無法承接。`);
            continue;
          }

          const update = await env.DB.prepare(
            `UPDATE tasks
             SET accepted_by = ?,
                 accepted_at = CURRENT_TIMESTAMP,
                 status = '處理中'
             WHERE id = ?
               AND status IN ('待承接', '待接收')
               AND accepted_by IS NULL`
          ).bind(operator, taskId).run();

          if (update.meta.changes !== 1) {
            await reply(token, `任務 #${taskId} 承接失敗，可能已由其他組長承接。`);
            continue;
          }

          const original = await getAssigneeName(task.assignee);

          await addLog(
            taskId,
            member.display_name,
            "承接任務",
            `由 ${member.display_name}（${member.shift || "班別未設定"}）承接；原指定負責人：${original}`
          );

          await reply(
            token,
            `【任務承接成功】\n\n` +
            `任務編號：#${taskId}\n` +
            `任務內容：${task.title}\n` +
            `原指定負責人：${original}\n` +
            `實際承接人：${member.display_name}\n` +
            `承接班別：${member.shift || "未設定"}\n` +
            `目前狀態：處理中`
          );
          continue;
        }

        // 指定班別及負責人的單筆新增
        if (/^新增任務\s+(日班|夜班)\s+.+/.test(message)) {
          const lines = message.split("\n");
          const match = lines[0].trim().match(
            /^新增任務\s+(日班|夜班)\s+(.+)$/
          );

          const shift = match[1];
          const assigneeName = match[2].trim();
          const title = lines.slice(1).join("\n").trim();

          if (!title) {
            await reply(
              token,
              "請在下一行輸入任務內容。\n\n範例：\n新增任務 夜班 莫堡安\n設備點檢確認"
            );
            continue;
          }

          const assigned = await env.DB.prepare(
            `SELECT line_user_id
             FROM members
             WHERE display_name = ?
               AND shift = ?
               AND role = '組長'
               AND active = 1`
          ).bind(assigneeName, shift).first();

          if (!assigned) {
            await reply(token, `找不到有效的組長：${assigneeName}\n班別：${shift}`);
            continue;
          }

          const result = await env.DB.prepare(
            `INSERT INTO tasks
             (title, assigned_by, assignee, shift, status)
             VALUES (?, ?, ?, ?, '待接收')`
          ).bind(title, operator, assigned.line_user_id, shift).run();

          await reply(
            token,
            `【指定任務建立成功】\n\n` +
            `任務編號：#${result.meta.last_row_id}\n` +
            `任務內容：${title}\n` +
            `負責班別：${shift}\n` +
            `指定負責人：${assigneeName}\n` +
            `逾時規則：30分鐘未承接將自動強制派工給指定人員。`
          );
          continue;
        }

        // 批次新增任務
        if (message.startsWith("批次新增任務")) {
          const lines = message.split("\n");
          const header = lines.shift().trim();

          const match = header.match(
            /^批次新增任務(?:\s+(日班|夜班)\s+(.+))?$/
          );

          if (!match) {
            await reply(token, "格式錯誤，請使用：批次新增任務 夜班 莫堡安");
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
            await reply(token, "請輸入1至20筆任務，每行一筆。");
            continue;
          }

          let assignee = null;
          let status = "待承接";

          if (assigneeName) {
            const assigned = await env.DB.prepare(
              `SELECT line_user_id
               FROM members
               WHERE display_name = ?
                 AND shift = ?
                 AND role = '組長'
                 AND active = 1`
            ).bind(assigneeName, shift).first();

            if (!assigned) {
              await reply(token, `找不到有效的組長：${assigneeName}\n班別：${shift}`);
              continue;
            }

            assignee = assigned.line_user_id;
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

          await reply(
            token,
            `【批次任務建立成功】\n\n` +
            `建立數量：${titles.length}筆\n` +
            `負責班別：${shift || "不限"}\n` +
            `負責人：${assigneeName || "自由承接"}\n` +
            `狀態：${status}\n` +
            `逾時規則：30分鐘未承接將自動強制派工。\n\n` +
            titles.map((title, i) =>
              `#${results[i]?.meta?.last_row_id ?? "已建立"} ${title}`
            ).join("\n")
          );
          continue;
        }

        // 原本的單筆自由承接新增
        if (message.startsWith("新增任務 ")) {
          const title = message.slice(5).trim();

          if (!title) {
            await reply(token, "請輸入任務內容。");
            continue;
          }

          const result = await env.DB.prepare(
            `INSERT INTO tasks (title, assigned_by, status)
             VALUES (?, ?, '待承接')`
          ).bind(title, operator).run();

          await reply(
            token,
            `任務建立成功！\n編號：${result.meta.last_row_id}\n內容：${title}\n狀態：待承接\n逾時規則：30分鐘未承接將自動派工給林奕圻。`
          );
          continue;
        }

        // 任務列表
        if (message === "任務列表") {
          const result = await env.DB.prepare(
            `SELECT
               tasks.id,
               tasks.title,
               tasks.status,
               tasks.deadline,
               tasks.shift,
               members.display_name AS assignee_name
             FROM tasks
             LEFT JOIN members
               ON tasks.assignee = members.line_user_id
             WHERE tasks.status != '已結案'
             ORDER BY tasks.id DESC
             LIMIT 20`
          ).all();

          const tasks = result.results || [];

          if (tasks.length === 0) {
            await reply(token, "目前沒有未結案任務。");
            continue;
          }

          const output = tasks.map(task =>
            `#${task.id} ${task.title}\n` +
            `狀態：${task.status}\n` +
            `班別：${task.shift || "不限"}\n` +
            `原指定負責人：${task.assignee_name || "自由承接"}\n` +
            `期限：${task.deadline || "未設定"}`
          );

          await reply(token, "【未結案任務】\n\n" + output.join("\n\n"));
        }
      }

      return new Response("OK");

    } catch (error) {
      console.error("Webhook error:", error);
      return new Response("Internal Server Error", { status: 500 });
    }
  },

  // 定時檢查逾時任務及每日固定任務
  async scheduled(controller, env, ctx) {
    try {
      // 找出發布超過30分鐘，仍未有人承接的任務
      const overdue = await env.DB.prepare(
        `SELECT id, title, assignee, shift
         FROM tasks
         WHERE status IN ('待承接', '待接收')
           AND accepted_by IS NULL
           AND datetime(created_at, '+30 minutes') <= datetime('now')
         ORDER BY id ASC`
      ).all();

      const tasks = overdue.results || [];
      const dispatched = [];

      // 找到自由承接任務的預設派工對象
      let defaultAssignee = null;

      if (tasks.some(task => !task.assignee)) {
        defaultAssignee = await env.DB.prepare(
          `SELECT line_user_id, display_name
           FROM members
           WHERE display_name = '林奕圻'
             AND role = '組長'
             AND active = 1
           LIMIT 1`
        ).first();
      }

      for (const task of tasks) {
        // 已指定任務派給原指定組長；自由任務派給林奕圻
        const targetId = task.assignee || defaultAssignee?.line_user_id;

        if (!targetId) {
          console.error(
            `任務 #${task.id} 無法派工：找不到有效的林奕圻帳號。`
          );
          continue;
        }

        const targetName = task.assignee
          ? await getMemberName(env, targetId)
          : "林奕圻";

        // 條件式更新，避免同一任務被重複派工
        const update = await env.DB.prepare(
          `UPDATE tasks
           SET assignee = COALESCE(assignee, ?),
               accepted_by = ?,
               accepted_at = CURRENT_TIMESTAMP,
               status = '處理中'
           WHERE id = ?
             AND status IN ('待承接', '待接收')
             AND accepted_by IS NULL
             AND datetime(created_at, '+30 minutes') <= datetime('now')`
        ).bind(targetId, targetId, task.id).run();

        if (update.meta.changes !== 1) continue;

        await env.DB.prepare(
          `INSERT INTO task_logs
           (task_id, operator, action, detail)
           VALUES (?, 'SYSTEM', '逾時自動派工', ?)`
        ).bind(
          task.id,
          `發布超過30分鐘無人承接，系統強制派工給 ${targetName}。`
        ).run();

        dispatched.push({
          id: task.id,
          title: task.title,
          name: targetName,
          shift: task.shift || "不限"
        });
      }

      // 公告逾時自動派工結果
      if (dispatched.length > 0) {
        const message =
          "【逾時自動強制派工公告】\n\n" +
          "以下任務發布超過30分鐘仍無人承接，系統已自動派工：\n\n" +
          dispatched.map(task =>
            `#${task.id} ${task.title}\n` +
            `班別：${task.shift}\n` +
            `強制負責人：${task.name}\n` +
            `狀態：處理中`
          ).join("\n\n");

        await pushScheduledGroup(env, message);
      }

      // 每日固定任務排程：UTC 00:10（日班）、12:10（夜班）
      const date = new Date(controller.scheduledTime);
      const hour = date.getUTCHours();
      const minute = date.getUTCMinutes();

      const shift = hour === 0 && minute === 10
        ? "日班"
        : hour === 12 && minute === 10
          ? "夜班"
          : null;

      if (!shift) return;

      const setting = await env.DB.prepare(
        `SELECT setting_value
         FROM bot_settings
         WHERE setting_key = 'line_group_id'`
      ).first();

      if (!setting?.setting_value) {
        console.error("尚未記錄 LINE 管理群組 ID。");
        return;
      }

      const statements = FIXED_TASKS.map(title =>
        env.DB.prepare(
          `INSERT INTO tasks
           (title, assigned_by, shift, status)
           VALUES (?, 'SYSTEM', ?, '待承接')`
        ).bind(title, shift)
      );

      const results = await env.DB.batch(statements);

      const lines = FIXED_TASKS.map((title, index) =>
        `#${results[index]?.meta?.last_row_id ?? "已建立"} ${title}`
      );

      const message =
        `【${shift}每日固定任務】\n\n` +
        `發布時間：${shift === "日班" ? "08:10" : "20:10"}\n` +
        `建立數量：${FIXED_TASKS.length}筆\n` +
        `承接期限：30分鐘\n\n` +
        lines.join("\n");

      await pushScheduledGroup(env, message);

    } catch (error) {
      console.error("Scheduled task error:", error);
    }
  }
};

// 取得指定人員姓名
async function getMemberName(env, userId) {
  const member = await env.DB.prepare(
    `SELECT display_name
     FROM members
     WHERE line_user_id = ?`
  ).bind(userId).first();

  return member?.display_name || "未登記人員";
}

// 定時任務發送群組訊息
async function pushScheduledGroup(env, message) {
  const setting = await env.DB.prepare(
    `SELECT setting_value
     FROM bot_settings
     WHERE setting_key = 'line_group_id'`
  ).first();

  if (!setting?.setting_value) {
    console.error("尚未記錄 LINE 管理群組 ID。");
    return;
  }

  const response = await fetch(
    "https://api.line.me/v2/bot/message/push",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`
      },
      body: JSON.stringify({
        to: setting.setting_value,
        messages: [{ type: "text", text: message }]
      })
    }
  );

  if (!response.ok) {
    console.error("LINE push error:", await response.text());
  }
}
