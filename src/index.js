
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

      // LINE 簽章驗證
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

        // 查詢已登記身分
        else if (message === "我的身分") {
          const member = await env.DB.prepare(
            `SELECT display_name, role, shift
             FROM members
             WHERE line_user_id = ? AND active = 1`
          ).bind(operator).first();

          if (!member) {
            await reply(event.replyToken, "尚未登記管理人員身分，請聯絡主管。");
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
            "【電鍍六課管理中心】\n\n我的ID：查詢 LINE ID\n我的身分：查詢管理身分\n新增任務 任務內容：建立任務\n任務列表：查詢未結案任務"
          );
        }

        // 新增任務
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
            `SELECT id, title, status, deadline
             FROM tasks
             WHERE status != '已結案'
             ORDER BY id DESC
             LIMIT 10`
          ).all();

          const tasks = result.results || [];

          if (tasks.length === 0) {
            await reply(event.replyToken, "目前沒有未結案任務。");
          } else {
            const lines = tasks.map(task =>
              `#${task.id} ${task.title}\n狀態：${task.status}\n期限：${task.deadline || "未設定"}`
            );

            await reply(
              event.replyToken,
              "【未結案任務】\n\n" + lines.join("\n\n")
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
