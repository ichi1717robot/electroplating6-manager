
export default {
  async fetch(request, env) {
    if (request.method === "GET") {
      return new Response("電鍍六課管理中心運作中！");
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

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

    for (const event of data.events || []) {
      if (
        event.type === "message" &&
        event.message?.type === "text" &&
        event.replyToken
      ) {
        await fetch("https://api.line.me/v2/bot/message/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${env.LINE_CHANNEL_ACCESS_TOKEN}`
          },
          body: JSON.stringify({
            replyToken: event.replyToken,
            messages: [{
              type: "text",
              text: "電鍍六課管理中心已收到訊息。"
            }]
          })
        });
      }
    }

    return new Response("OK");
  }
};
