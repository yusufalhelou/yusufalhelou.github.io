import { EmailMessage } from "cloudflare:email";

const ALLOWED_ORIGINS = new Set([
  "https://yusufalhelou.com",
  "https://www.yusufalhelou.com",
]);

const EXPECTED_ACTION = "contact";
const MAX_BODY_BYTES = 16384;
const SUCCESS_MESSAGE = "Thank you for reaching out! I will get back to you soon.";

function jsonResponse(body, status, origin, extraHeaders = {}) {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });

  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
    headers.set("Vary", "Origin");
  }

  for (const [key, value] of Object.entries(extraHeaders)) {
    headers.set(key, value);
  }

  return new Response(JSON.stringify(body), { status, headers });
}

function isAllowedOriginOrReferer(origin, referer) {
  if (origin) {
    return ALLOWED_ORIGINS.has(origin);
  }
  if (!referer) {
    return false;
  }
  return (
    referer === "https://yusufalhelou.com" ||
    referer.startsWith("https://yusufalhelou.com/") ||
    referer === "https://www.yusufalhelou.com" ||
    referer.startsWith("https://www.yusufalhelou.com/")
  );
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function utf8ToBase64(text) {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function wrapBase64(b64, lineLength = 76) {
  const lines = [];
  for (let i = 0; i < b64.length; i += lineLength) {
    lines.push(b64.slice(i, i + lineLength));
  }
  return lines.join("\r\n");
}

function encodeRfc2047Utf8(text) {
  return `=?UTF-8?B?${utf8ToBase64(text)}?=`;
}

function buildRawMime({ fromAddr, fromName, toAddr, replyTo, subject, text }) {
  const safeFromAddr = String(fromAddr).replace(/[\r\n]/g, "").trim();
  const safeToAddr = String(toAddr).replace(/[\r\n]/g, "").trim();
  const safeReplyTo = String(replyTo).replace(/[\r\n]/g, "").trim();
  const safeFromName = String(fromName).replace(/[\r\n]/g, "").trim();
  const safeSubject = String(subject).replace(/[\r\n]/g, " ").trim();
  const domain = safeFromAddr.split("@")[1] || "yusufalhelou.com";
  const messageId = `<${crypto.randomUUID()}@${domain}>`;
  const dateHeader = new Date().toUTCString();
  const encodedBody = wrapBase64(utf8ToBase64(String(text).replace(/\r?\n/g, "\r\n")));

  const headers = [
    `From: ${encodeRfc2047Utf8(safeFromName)} <${safeFromAddr}>`,
    `To: <${safeToAddr}>`,
    `Reply-To: <${safeReplyTo}>`,
    `Subject: ${encodeRfc2047Utf8(safeSubject)}`,
    `Date: ${dateHeader}`,
    `Message-ID: ${messageId}`,
    `MIME-Version: 1.0`,
    `Content-Type: text/plain; charset="UTF-8"`,
    `Content-Transfer-Encoding: base64`,
  ];

  return `${headers.join("\r\n")}\r\n\r\n${encodedBody}\r\n`;
}

async function parseRequestFields(request) {
  const contentType = (request.headers.get("Content-Type") || "").toLowerCase();

  if (contentType.includes("application/json")) {
    const rawText = await request.text();
    if (new TextEncoder().encode(rawText).byteLength > MAX_BODY_BYTES) {
      return { error: "Payload too large.", status: 413 };
    }
    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { error: "Invalid JSON request body.", status: 400 };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: "Invalid request payload.", status: 400 };
    }
    return {
      fields: {
        name: typeof parsed.name === "string" ? parsed.name : "",
        email: typeof parsed.email === "string" ? parsed.email : "",
        message: typeof parsed.message === "string" ? parsed.message : "",
        topic_code: typeof parsed.topic_code === "string" ? parsed.topic_code : "",
        "cf-turnstile-response":
          typeof parsed["cf-turnstile-response"] === "string"
            ? parsed["cf-turnstile-response"]
            : "",
      },
    };
  }

  if (
    contentType.includes("multipart/form-data") ||
    contentType.includes("application/x-www-form-urlencoded")
  ) {
    let formData;
    try {
      formData = await request.formData();
    } catch {
      return { error: "Invalid form submission.", status: 400 };
    }
    const getStr = (key) => {
      const val = formData.get(key);
      return typeof val === "string" ? val : "";
    };
    return {
      fields: {
        name: getStr("name"),
        email: getStr("email"),
        message: getStr("message"),
        topic_code: getStr("topic_code"),
        "cf-turnstile-response": getStr("cf-turnstile-response"),
      },
    };
  }

  return { error: "Unsupported Content-Type.", status: 400 };
}

function validateContactFields(fields) {
  const rawName = String(fields.name || "");
  if (/[\r\n]/.test(rawName)) {
    return { ok: false, field: "name", error: "Please enter a valid single-line name." };
  }
  const name = rawName.trim();
  if (name.length < 2 || name.length > 100) {
    return { ok: false, field: "name", error: "Name must be between 2 and 100 characters." };
  }
  if (/[<>]/.test(name)) {
    return { ok: false, field: "name", error: "Name cannot contain HTML characters." };
  }
  if (
    /(?:https?:\/\/|www\.|share\.google|telegra\.ph|\b[a-z0-9-]+\.(?:com|net|org|io|cc|ru|xyz|top|info|biz|me|ly|ph|co)\b)/i.test(
      name,
    )
  ) {
    return { ok: false, field: "name", error: "Please enter your name without links or domains." };
  }

  const email = String(fields.email || "").trim();
  if (/[\r\n\s<>]/.test(email) || email.length < 5 || email.length > 254) {
    return { ok: false, field: "email", error: "Please enter a valid email address." };
  }
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]{2,}$/.test(email)) {
    return { ok: false, field: "email", error: "Please enter a valid email address." };
  }

  const message = String(fields.message || "").replace(/\r\n/g, "\n").trim();
  if (message.length < 5 || message.length > 3000) {
    return { ok: false, field: "message", error: "Message must be between 5 and 3000 characters." };
  }
  if (/<a\b|<script\b|\[url\b/i.test(message)) {
    return { ok: false, field: "message", error: "HTML or BBCode link markup is not allowed." };
  }
  const urlMatches = message.match(/(?:https?:\/\/|www\.)/gi) || [];
  if (urlMatches.length > 2) {
    return { ok: false, field: "message", error: "Please include at most 2 URLs in your message." };
  }
  if (/(.)\1{14,}/.test(message)) {
    return { ok: false, field: "message", error: "Message contains excessive repeated characters." };
  }

  return { ok: true, name, email, message };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const referer = request.headers.get("Referer");

    if (request.method === "OPTIONS") {
      if (origin && ALLOWED_ORIGINS.has(origin)) {
        return new Response(null, {
          status: 204,
          headers: {
            "Access-Control-Allow-Origin": origin,
            "Access-Control-Allow-Methods": "POST, OPTIONS",
            "Access-Control-Allow-Headers": "Content-Type, Accept",
            "Access-Control-Max-Age": "86400",
            Vary: "Origin",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      return jsonResponse({ ok: false, error: "Forbidden origin." }, 403, origin);
    }

    if (request.method !== "POST") {
      return jsonResponse({ ok: false, error: "Method not allowed." }, 405, origin, {
        Allow: "POST, OPTIONS",
      });
    }

    if (!isAllowedOriginOrReferer(origin, referer)) {
      console.log(JSON.stringify({ event: "origin_blocked", hasOrigin: Boolean(origin), hasReferer: Boolean(referer) }));
      return jsonResponse({ ok: false, error: "Forbidden origin." }, 403, origin);
    }

    const contentLengthHeader = request.headers.get("Content-Length");
    if (contentLengthHeader !== null) {
      const parsedLength = Number(contentLengthHeader);
      if (!Number.isFinite(parsedLength) || parsedLength > MAX_BODY_BYTES) {
        return jsonResponse({ ok: false, error: "Request payload too large." }, 413, origin);
      }
    }

    const clientIp = request.headers.get("CF-Connecting-IP") || "unknown";
    if (env.CONTACT_RATE_LIMITER) {
      const { success } = await env.CONTACT_RATE_LIMITER.limit({ key: `contact:${clientIp}` });
      if (!success) {
        console.log(JSON.stringify({ event: "rate_limited" }));
        return jsonResponse(
          { ok: false, error: "Too many messages sent. Please wait a minute and try again." },
          429,
          origin,
        );
      }
    }

    const parsed = await parseRequestFields(request);
    if (parsed.error) {
      console.log(JSON.stringify({ event: "parse_error", status: parsed.status }));
      return jsonResponse({ ok: false, error: parsed.error }, parsed.status, origin);
    }

    const fields = parsed.fields;

    if (String(fields.topic_code || "").trim().length > 0) {
      console.log(JSON.stringify({ event: "honeypot_blocked" }));
      return jsonResponse({ ok: true, message: SUCCESS_MESSAGE }, 200, origin);
    }

    const token = fields["cf-turnstile-response"];
    const expectedHostnames = new Set(
      String(env.TURNSTILE_HOSTNAMES || "")
        .split(",")
        .map((h) => h.trim())
        .filter(Boolean),
    );

    if (
      typeof token !== "string" ||
      token.length === 0 ||
      token.length > 2048 ||
      expectedHostnames.size === 0 ||
      !env.TURNSTILE_SECRET
    ) {
      console.log(JSON.stringify({ event: "turnstile_missing_or_misconfigured" }));
      return jsonResponse(
        { ok: false, error: "Security verification failed. Please refresh and try again." },
        403,
        origin,
      );
    }

    const siteverifyParams = new URLSearchParams({
      secret: env.TURNSTILE_SECRET,
      response: token,
    });
    if (clientIp !== "unknown") {
      siteverifyParams.set("remoteip", clientIp);
    }

    let verifyResult;
    try {
      const verifyResponse = await fetch(
        "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          signal: AbortSignal.timeout(10_000),
          body: siteverifyParams,
        },
      );
      if (!verifyResponse.ok) {
        throw new Error(`siteverify HTTP ${verifyResponse.status}`);
      }
      verifyResult = await verifyResponse.json();
    } catch (err) {
      console.log(
        JSON.stringify({
          event: "turnstile_fetch_error",
          message: String(err?.message || err),
        }),
      );
      return jsonResponse(
        { ok: false, error: "Security verification failed. Please try again." },
        403,
        origin,
      );
    }

    console.log(
      JSON.stringify({
        event: "turnstile_verify",
        success: Boolean(verifyResult?.success),
        action: verifyResult?.action || null,
        hostname: verifyResult?.hostname || null,
        errorCodes: verifyResult?.["error-codes"] || [],
      }),
    );

    if (
      verifyResult?.success !== true ||
      verifyResult?.action !== EXPECTED_ACTION ||
      !expectedHostnames.has(verifyResult?.hostname)
    ) {
      return jsonResponse(
        { ok: false, error: "Security verification failed. Please try again." },
        403,
        origin,
      );
    }

    const validation = validateContactFields(fields);
    if (!validation.ok) {
      console.log(JSON.stringify({ event: "validation_failed", field: validation.field }));
      return jsonResponse({ ok: false, error: validation.error }, 400, origin);
    }

    const { name, email, message } = validation;
    const contactFrom = env.CONTACT_FROM || "contact@yusufalhelou.com";
    const contactTo = env.CONTACT_TO || "yusufalhelou@gmail.com";
    const subject = `New Portfolio Message from ${name}`;
    const timestampUtc = new Date().toISOString();

    const text = [
      "New contact form submission from yusufalhelou.com",
      "",
      `Name: ${name}`,
      `Email: ${email}`,
      `Submitted (UTC): ${timestampUtc}`,
      "",
      "Message:",
      message,
    ].join("\n");

    const html = `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color: #111; line-height: 1.5; max-width: 640px;">
        <h2 style="margin: 0 0 12px 0; font-size: 18px;">New Contact Form Submission</h2>
        <p style="margin: 4px 0;"><strong>Name:</strong> ${escapeHtml(name)}</p>
        <p style="margin: 4px 0;"><strong>Email:</strong> <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></p>
        <p style="margin: 4px 0 16px 0; color: #555; font-size: 13px;"><strong>Submitted (UTC):</strong> ${escapeHtml(timestampUtc)}</p>
        <div style="padding: 12px 16px; background: #f6f8fa; border-radius: 6px; white-space: pre-wrap;">${escapeHtml(message)}</div>
      </div>
    `.trim();

    let sendResult;
    try {
      try {
        sendResult = await env.CONTACT_EMAIL.send({
          from: { email: contactFrom, name: "Yusuf Alhelou Portfolio" },
          to: contactTo,
          replyTo: email,
          subject,
          text,
          html,
        });
      } catch (primaryErr) {
        if (
          primaryErr instanceof TypeError ||
          primaryErr?.code === "E_SENDER_DOMAIN_NOT_AVAILABLE"
        ) {
          const rawMime = buildRawMime({
            fromAddr: contactFrom,
            fromName: "Yusuf Alhelou Portfolio",
            toAddr: contactTo,
            replyTo: email,
            subject,
            text,
          });
          const rawMessage = new EmailMessage(contactFrom, contactTo, rawMime);
          sendResult = await env.CONTACT_EMAIL.send(rawMessage);
        } else {
          throw primaryErr;
        }
      }
    } catch (err) {
      console.log(
        JSON.stringify({
          event: "email_send_error",
          code: err?.code || null,
          message: String(err?.message || err),
        }),
      );
      return jsonResponse(
        { ok: false, error: "Could not deliver your message right now. Please try again shortly." },
        502,
        origin,
      );
    }

    console.log(
      JSON.stringify({
        event: "email_sent",
        messageId: sendResult?.messageId || null,
      }),
    );

    return jsonResponse({ ok: true, message: SUCCESS_MESSAGE }, 200, origin);
  },
};
