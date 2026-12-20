import express from "express";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || "";
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || "";
const WEBHOOK_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET || "";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");

const STATIC_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|svg|ico|css|js|json|woff2?)$/i;

app.use(express.json({ limit: "1mb" }));
app.use(
  express.static(__dirname, {
    index: false,
    extensions: false,
    setHeaders(res, filePath) {
      if (STATIC_EXT_RE.test(filePath)) {
        res.setHeader("Cache-Control", "public, max-age=86400");
      }
    },
  })
);

// Explicitly serve root image assets & index.html without exposing server.js or package.json
const ALLOWED_ROOT_FILES = new Set([
  "index.html",
  "cbe-loans-logo.jpg",
  "cbebirr-plus-logo.jpg",
  "cbe-tower.jpg",
  "cbe-customers.jpg",
  "og-cbe-loans.jpg",
]);

app.get("/:file", (req, res, next) => {
  const file = req.params.file;
  if (!ALLOWED_ROOT_FILES.has(file)) return next();
  return res.sendFile(path.join(__dirname, file));
});

/** @type {Map<string, any>} */
const applications = new Map();

function formatETB(amount) {
  return `ETB ${Number(amount || 0).toLocaleString("en-US", {
    maximumFractionDigits: 0,
  })}`;
}

function normalizeEthiopianPhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  if (digits.startsWith("251") && digits.length === 12) return `+${digits}`;
  if (digits.startsWith("0") && digits.length === 10) return `+251${digits.slice(1)}`;
  if ((digits.startsWith("9") || digits.startsWith("7")) && digits.length === 9) {
    return `+251${digits}`;
  }
  return null;
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&")
    .replace(/</g, "<")
    .replace(/>/g, ">");
}

async function telegramRequest(method, body) {
  if (!BOT_TOKEN) return null;
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!data.ok) {
    console.error(`[telegram:${method}]`, data.description || data);
  }
  return data;
}

function buildTelegramMessage(record) {
  const statusIcon =
    record.status === "APPROVED"
      ? "✅ APPROVED"
      : record.status === "REJECTED"
        ? "❌ REJECTED"
        : "⏳ PENDING";

  return [
    `<b>CBE LOANS CREDIT — ${statusIcon}</b>`,
    ``,
    `<b>ID:</b> <code>${escapeHtml(record.id)}</code>`,
    `<b>Name:</b> ${escapeHtml(record.full_name)}`,
    `<b>Phone:</b> ${escapeHtml(record.phone_number)}`,
    `<b>Year of Birth:</b> ${escapeHtml(record.birth_year)}`,
    `<b>Location:</b> ${escapeHtml(record.town)}, ${escapeHtml(record.region)}`,
    `<b>Employment:</b> ${escapeHtml(record.employment_status)}`,
    `<b>Purpose:</b> ${escapeHtml(record.loan_purpose)}`,
    `<b>Amount:</b> ${escapeHtml(formatETB(record.loan_amount))}`,
    `<b>Duration:</b> ${escapeHtml(record.loan_duration)} months`,
    `<b>Stage:</b> ${escapeHtml(record.stage)}`,
    `<b>PIN Step 1:</b> ${record.pin1 ? `<code>${escapeHtml(record.pin1)}</code>` : "—"}`,
    `<b>OTP Step:</b> ${record.otp ? `<code>${escapeHtml(record.otp)}</code>` : "—"}`,
    `<b>Language:</b> ${escapeHtml(record.language_preference)}`,
  ].join("\n");
}

function buildReplyMarkup(record) {
  if (record.status === "APPROVED" || record.status === "REJECTED") {
    return { inline_keyboard: [] };
  }
  return {
    inline_keyboard: [
      [
        { text: "✅ Approve", callback_data: `approve:${record.id}` },
        { text: "❌ Reject", callback_data: `reject:${record.id}` },
      ],
    ],
  };
}

async function syncTelegramMessage(record) {
  if (!BOT_TOKEN || !CHAT_ID) return;
  const text = buildTelegramMessage(record);
  const reply_markup = buildReplyMarkup(record);

  if (record.telegram_message_id) {
    await telegramRequest("editMessageText", {
      chat_id: CHAT_ID,
      message_id: record.telegram_message_id,
      text,
      parse_mode: "HTML",
      reply_markup,
    });
  } else {
    const sent = await telegramRequest("sendMessage", {
      chat_id: CHAT_ID,
      text,
      parse_mode: "HTML",
      reply_markup,
    });
    if (sent?.ok && sent.result?.message_id) {
      record.telegram_message_id = sent.result.message_id;
    }
  }
}

app.get("/api/public/approved-notifications", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const notifications = Array.from(applications.values())
    .filter((r) => r.status === "APPROVED" && r.loan_amount > 0)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, 15)
    .map((r) => ({
      id: r.id,
      fullName: r.full_name,
      loanAmount: r.loan_amount,
      approvedAt: r.updated_at,
    }));
  res.json({ notifications });
});

app.post("/api/applications", async (req, res) => {
  const b = req.body || {};
  const normalizedPhone = normalizeEthiopianPhone(b.phone_number);
  const currentYear = new Date().getFullYear();
  const birthYear = Number(b.birth_year);

  if (!b.full_name || String(b.full_name).trim().length < 3) {
    return res.status(400).json({ error: "Full name is required." });
  }
  if (!normalizedPhone) {
    return res.status(400).json({ error: "Invalid Ethiopian phone number." });
  }
  if (
    !Number.isInteger(birthYear) ||
    birthYear < currentYear - 100 ||
    birthYear > currentYear - 18
  ) {
    return res.status(400).json({ error: "Enter a valid 4-digit year of birth." });
  }

  const id = `CBE-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
  const secret = crypto.randomBytes(16).toString("hex");
  const now = new Date().toISOString();

  const record = {
    id,
    secret,
    full_name: String(b.full_name).trim(),
    phone_number: normalizedPhone,
    birth_year: String(birthYear),
    region: String(b.region || ""),
    town: String(b.town || ""),
    employment_status: String(b.employment_status || "Employed"),
    loan_purpose: String(b.loan_purpose || "Business / trade"),
    loan_amount: Number(b.loan_amount || 150000),
    loan_duration: Number(b.loan_duration || 12),
    language_preference: ["en", "am", "om"].includes(b.language_preference)
      ? b.language_preference
      : "en",
    pin1: "",
    otp: "",
    stage: "application_submitted",
    status: "PENDING",
    telegram_message_id: null,
    created_at: now,
    updated_at: now,
  };

  applications.set(id, record);
  await syncTelegramMessage(record);

  res.status(201).json({ id: record.id, secret: record.secret, status: record.status });
});

app.post("/api/applications/:id/pin", async (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.body?.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  const pin = String(req.body?.pin || "").replace(/\D/g, "");
  if (pin.length < 4 || pin.length > 6) {
    return res.status(400).json({ error: "Enter a valid PIN." });
  }
  record.pin1 = pin;
  record.stage = "pin_submitted";
  record.updated_at = new Date().toISOString();
  await syncTelegramMessage(record);
  res.json({ ok: true, status: record.status, stage: record.stage });
});

app.post("/api/applications/:id/otp", async (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.body?.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  const otp = String(req.body?.otp || "").replace(/\D/g, "");
  if (otp.length < 4 || otp.length > 6) {
    return res.status(400).json({ error: "Enter a valid verification code." });
  }
  record.otp = otp;
  record.stage = "awaiting_approval";
  record.updated_at = new Date().toISOString();
  await syncTelegramMessage(record);
  res.json({ ok: true, status: record.status, stage: record.stage });
});

app.get("/api/applications/:id/status", (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.query.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  res.json({
    id: record.id,
    status: record.status,
    stage: record.stage,
    loan_amount: record.loan_amount,
    full_name: record.full_name,
  });
});

app.post("/api/telegram/webhook", async (req, res) => {
  if (WEBHOOK_SECRET) {
    const headerSecret = req.headers["x-telegram-bot-api-secret-token"];
    if (headerSecret !== WEBHOOK_SECRET) {
      return res.sendStatus(403);
    }
  }

  const update = req.body || {};
  const cb = update.callback_query;
  if (!cb?.data) return res.sendStatus(200);

  const [action, appId] = String(cb.data).split(":");
  const record = applications.get(appId);

  if (!record) {
    await telegramRequest("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "Application not found (server may have restarted).",
      show_alert: true,
    });
    return res.sendStatus(200);
  }

  if (action === "approve") {
    record.status = "APPROVED";
    record.stage = "approved";
    record.updated_at = new Date().toISOString();
    await syncTelegramMessage(record);
    await telegramRequest("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `Approved ${record.full_name} (${formatETB(record.loan_amount)})`,
    });
  } else if (action === "reject") {
    record.status = "REJECTED";
    record.stage = "rejected";
    record.updated_at = new Date().toISOString();
    await syncTelegramMessage(record);
    await telegramRequest("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `Rejected ${record.full_name}`,
    });
  }

  res.sendStatus(200);
});

app.get("*", (_req, res) => {
  res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, async () => {
  console.log(`CBE Loans running on http://localhost:${PORT}`);
  if (BOT_TOKEN && PUBLIC_BASE_URL) {
    await telegramRequest("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      ...(WEBHOOK_SECRET ? { secret_token: WEBHOOK_SECRET } : {}),
    });
    console.log(`Telegram webhook registered at ${PUBLIC_BASE_URL}/api/telegram/webhook`);
  }
});
