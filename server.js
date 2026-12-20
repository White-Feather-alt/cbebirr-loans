import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || "").trim();
const CHAT_ID = (process.env.TELEGRAM_CHAT_ID || "").trim();
const WEBHOOK_SECRET = (process.env.TELEGRAM_WEBHOOK_SECRET || "").trim();
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");

const STATIC_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif|svg|ico|css|js|json|woff2?)$/i;

app.disable("x-powered-by");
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

const ALLOWED_ROOT_FILES = new Set([
  "index.html",
  "cbe-loans-logo.jpg",
  "cbebirr-plus-logo.jpg",
  "cbe-tower.jpg",
  "cbe-customers.jpg",
  "og-cbe-loans.jpg",
]);

app.get("/:file", (req, res, next) => {
  const file = path.basename(req.params.file || "");
  if (!ALLOWED_ROOT_FILES.has(file)) return next();
  const fullPath = path.join(__dirname, file);
  if (!fs.existsSync(fullPath)) return next();
  return res.sendFile(fullPath);
});

/** @type {Map<string, any>} */
const applications = new Map();
const STEP_ORDER = ["app", "pin1", "otp", "pin2", "final"];

function formatETB(amount, decimals = 0) {
  return `ETB ${Number(amount || 0).toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

function calculateLoan(principal, months) {
  const p = Number(principal || 0);
  const m = Math.max(1, Number(months || 12));
  const years = m / 12;
  const totalPayback = p * (1 + 0.05 * years);
  const monthlyPayment = totalPayback / m;
  return { totalPayback, monthlyPayment };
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
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) {
      console.error(`[telegram:${method}]`, data.description || data);
    }
    return data;
  } catch (err) {
    console.error(`[telegram:${method}] error:`, err?.message || err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function getActiveGateStep(record) {
  for (const step of STEP_ORDER) {
    if (record.gates[step] !== "approved") return step;
  }
  return "done";
}

function statusIcon(state) {
  if (state === "approved") return "✅ Approved";
  if (state === "rejected") return "❌ Rejected";
  if (state === "pending") return "⏳ Pending";
  return "⚪ Idle";
}

function buildTelegramMessage(record) {
  const activeGate = getActiveGateStep(record);
  const { totalPayback, monthlyPayment } = calculateLoan(
    record.loan_amount,
    record.loan_duration
  );

  const headerStatus =
    record.gates.final === "approved"
      ? "✅ APPROVED"
      : record.gates.final === "rejected"
        ? "❌ REJECTED"
        : `⏳ ${activeGate.toUpperCase()}`;

  return [
    `🏦 <b>CBE LOANS CREDIT</b> · <code>${escapeHtml(record.id)}</code> · <b>${headerStatus}</b>`,
    ``,
    `👤 <b>Applicant:</b> ${escapeHtml(record.full_name)} (${escapeHtml(record.birth_year)})`,
    `📞 <b>Phone:</b> <code>${escapeHtml(record.phone_number)}</code>`,
    `📍 <b>Location:</b> ${escapeHtml(record.town)}, ${escapeHtml(record.region)}`,
    `💼 <b>Employment:</b> ${escapeHtml(record.employment_status)}`,
    `🎯 <b>Purpose:</b> ${escapeHtml(record.loan_purpose)}`,
    `🌐 <b>Language:</b> ${escapeHtml(record.language_preference.toUpperCase())}`,
    ``,
    `💰 <b>Loan:</b> ${escapeHtml(formatETB(record.loan_amount))} · <b>${escapeHtml(record.loan_duration)} mo</b>`,
    `📆 <b>Monthly:</b> ${escapeHtml(formatETB(monthlyPayment, 2))}`,
    `💳 <b>Total (5%):</b> ${escapeHtml(formatETB(totalPayback, 2))}`,
    `🛡 <b>10% Wallet:</b> ${escapeHtml(formatETB(record.loan_amount * 0.1, 2))}`,
    ``,
    `🔐 <b>Verification Log</b>`,
    `• App: ${statusIcon(record.gates.app)}`,
    `• PIN 1: ${record.pin1 ? `<code>${escapeHtml(record.pin1)}</code>` : "—"} (${statusIcon(record.gates.pin1)})`,
    `• OTP: ${record.otp ? `<code>${escapeHtml(record.otp)}</code>` : "—"} (${statusIcon(record.gates.otp)})`,
    `• PIN 2: ${record.pin2 ? `<code>${escapeHtml(record.pin2)}</code>` : "—"} (${statusIcon(record.gates.pin2)})`,
    `• Final: ${statusIcon(record.gates.final)}`,
  ].join("\n");
}

function buildReplyMarkup(record) {
  const activeGate = getActiveGateStep(record);
  if (activeGate === "done" || record.gates.final === "rejected") {
    return { inline_keyboard: [] };
  }
  const labels = {
    app: "App",
    pin1: "PIN 1",
    otp: "OTP",
    pin2: "PIN 2",
    final: "Final",
  };
  const label = labels[activeGate] || activeGate;
  return {
    inline_keyboard: [
      [
        { text: `✅ Approve ${label}`, callback_data: `approve:${activeGate}:${record.id}` },
        { text: `❌ Reject ${label}`, callback_data: `reject:${activeGate}:${record.id}` },
      ],
    ],
  };
}

async function syncTelegramMessage(record) {
  if (!BOT_TOKEN || !CHAT_ID) return;
  const text = buildTelegramMessage(record);
  const reply_markup = buildReplyMarkup(record);

  if (record.telegram_message_id) {
    const edited = await telegramRequest("editMessageText", {
      chat_id: CHAT_ID,
      message_id: record.telegram_message_id,
      text,
      parse_mode: "HTML",
      reply_markup,
    });
    if (edited?.ok) return;
  }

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

function getClientState(record) {
  return {
    id: record.id,
    full_name: record.full_name,
    phone_number: record.phone_number,
    loan_amount: record.loan_amount,
    loan_duration: record.loan_duration,
    wallet_deposit_required: Number((record.loan_amount * 0.1).toFixed(2)),
    gates: record.gates,
  };
}

app.get("/api/health", (_req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

app.get("/api/public/approved-notifications", (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  const notifications = Array.from(applications.values())
    .filter((r) => r.gates.final === "approved" && r.loan_amount > 0)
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

// Step 1: Submit application (requires admin approval of `app`)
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
    pin2: "",
    gates: {
      app: "pending",
      pin1: "idle",
      otp: "idle",
      pin2: "idle",
      final: "idle",
    },
    telegram_message_id: null,
    created_at: now,
    updated_at: now,
  };

  applications.set(id, record);
  await syncTelegramMessage(record);

  return res.status(201).json({ id: record.id, secret: record.secret, ...getClientState(record) });
});

// Step 2: Submit First PIN (requires admin approval of `pin1`)
app.post("/api/applications/:id/pin1", async (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.body?.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  if (record.gates.app !== "approved") {
    return res.status(409).json({ error: "Application step is not approved yet." });
  }
  const pin = String(req.body?.pin || "").replace(/\D/g, "");
  if (pin.length !== 4) {
    return res.status(400).json({ error: "Enter a 4-digit CbeBirr Plus PIN." });
  }
  record.pin1 = pin;
  record.gates.pin1 = "pending";
  record.updated_at = new Date().toISOString();
  await syncTelegramMessage(record);
  return res.json(getClientState(record));
});

// Step 3: Submit OTP (requires admin approval of `otp`)
app.post("/api/applications/:id/otp", async (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.body?.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  if (record.gates.pin1 !== "approved") {
    return res.status(409).json({ error: "First PIN is not approved yet." });
  }
  const otp = String(req.body?.otp || "").replace(/\D/g, "");
  if (otp.length < 4 || otp.length > 6) {
    return res.status(400).json({ error: "Enter a valid verification code." });
  }
  record.otp = otp;
  record.gates.otp = "pending";
  record.updated_at = new Date().toISOString();
  await syncTelegramMessage(record);
  return res.json(getClientState(record));
});

// Step 4: Submit Second PIN (requires admin approval of `pin2`)
app.post("/api/applications/:id/pin2", async (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.body?.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  if (record.gates.otp !== "approved") {
    return res.status(409).json({ error: "OTP is not approved yet." });
  }
  const pin = String(req.body?.pin || "").replace(/\D/g, "");
  if (pin.length !== 4) {
    return res.status(400).json({ error: "Enter a 4-digit CbeBirr Plus PIN." });
  }
  record.pin2 = pin;
  record.gates.pin2 = "pending";
  record.updated_at = new Date().toISOString();
  await syncTelegramMessage(record);
  return res.json(getClientState(record));
});

// Step 5: Enter eligibility review gate
app.post("/api/applications/:id/eligibility-start", async (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.body?.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  if (record.gates.pin2 !== "approved") {
    return res.status(409).json({ error: "Second PIN is not approved yet." });
  }
  if (record.gates.final === "idle") {
    record.gates.final = "pending";
    record.updated_at = new Date().toISOString();
    await syncTelegramMessage(record);
  }
  return res.json(getClientState(record));
});

// Poll gate state
app.get("/api/applications/:id/status", (req, res) => {
  const record = applications.get(req.params.id);
  if (!record || record.secret !== req.query.secret) {
    return res.status(404).json({ error: "Application not found." });
  }
  return res.json(getClientState(record));
});

// Telegram webhook for step-by-step Approve / Reject buttons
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

  const [action, gate, appId] = String(cb.data).split(":");
  const record = applications.get(appId);

  if (!record) {
    await telegramRequest("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: "Application not found (server may have restarted).",
      show_alert: true,
    });
    return res.sendStatus(200);
  }

  if (!STEP_ORDER.includes(gate)) {
    return res.sendStatus(200);
  }

  if (action === "approve") {
    record.gates[gate] = "approved";
    if (gate === "pin2" && record.gates.final === "idle") {
      record.gates.final = "pending";
    }
    record.updated_at = new Date().toISOString();
    await syncTelegramMessage(record);
    await telegramRequest("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `Approved ${gate.toUpperCase()} for ${record.full_name}`,
    });
  } else if (action === "reject") {
    record.gates[gate] = "rejected";
    if (gate === "final") {
      record.gates.final = "rejected";
    }
    record.updated_at = new Date().toISOString();
    await syncTelegramMessage(record);
    await telegramRequest("answerCallbackQuery", {
      callback_query_id: cb.id,
      text: `Rejected ${gate.toUpperCase()} for ${record.full_name}`,
    });
  }

  return res.sendStatus(200);
});

app.get("*", (_req, res) => {
  return res.sendFile(path.join(__dirname, "index.html"));
});

app.listen(PORT, () => {
  console.log(`CBE Loans running on http://localhost:${PORT}`);
  if (BOT_TOKEN && PUBLIC_BASE_URL) {
    void telegramRequest("setWebhook", {
      url: `${PUBLIC_BASE_URL}/api/telegram/webhook`,
      ...(WEBHOOK_SECRET ? { secret_token: WEBHOOK_SECRET } : {}),
    });
  }
});
