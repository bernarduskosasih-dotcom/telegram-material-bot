const express = require("express");
const cron = require("node-cron");
const {
  showMainMenu, startReport, showMaterials, askQuantity,
  askDate, askProject, confirmAndSave, showTodayStatus,
  showHistory, showStockStatus, showProjectMenu, startAddProject,
  saveProject, showToggleProjects, toggleProject,
  startTransferProject, showTransferTargets, startTransferNewProject,
  createTransferTargetAndConfirm, confirmTransfer, executeTransfer,
  startRestock, askRestockQuantity, confirmRestock,
  showRecentEntries, deleteEntry,
  showProjectReport, showProjectDetail,
  sendDailyReport,
  startAdjustment, showAdjustMaterials, askAdjustQuantity, confirmAdjustment,
  startAdjustExcel, processAdjustmentExcel,
  getSession, clearSession, saveSession, isValidDate, isMaster,
} = require("./lib/material");
const { showBoxMenu, handleBoxCallback, handleBoxText } = require("./lib/box");
const { sendMessage, answerCallback, getFileBuffer } = require("./lib/telegram");

const app = express();
app.use(express.json());

app.get("/", (req, res) => res.send("Bot APT Material v3.2.1 running!"));

// ============================================================
// Endpoint untuk daily report (dipanggil oleh cron)
// ============================================================
// Guard supaya report harian tidak terkirim dobel kalau cron-job.org
// dan penjadwal internal sama-sama aktif pada hari yang sama.
let lastDailyReportDate = null;

function jakartaToday() {
  return new Date().toLocaleDateString("sv-SE", { timeZone: "Asia/Jakarta" });
}

async function runDailyReportOnce(source) {
  const today = jakartaToday();
  if (lastDailyReportDate === today) {
    console.log(`[daily-report] ${source}: sudah terkirim hari ini (${today}), dilewati`);
    return { skipped: true, date: today };
  }
  const result = await sendDailyReport();
  lastDailyReportDate = today;
  console.log(`[daily-report] ${source}: terkirim (${today})`);
  return result;
}

app.get("/api/daily-report", async (req, res) => {
  const secret = req.query.secret;
  if (secret !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  try {
    const result = await runDailyReportOnce("endpoint");
    res.json({ ok: true, ...result });
  } catch (err) {
    console.error("Daily report error:", err);
    res.status(500).json({ error: err.message });
  }
});

// ============================================================
// Penjadwal internal: report harian jam 08:00 WIB
// (menggantikan cron-job.org; butuh Render Starter agar server tidak tidur)
// ============================================================
cron.schedule(
  "0 8 * * *",
  async () => {
    try {
      await runDailyReportOnce("cron-internal");
    } catch (err) {
      console.error("Daily report (cron internal) error:", err);
    }
  },
  { timezone: "Asia/Jakarta" }
);

function isAllowed(userId) {
  const allowed = process.env.ALLOWED_USER_IDS;
  if (!allowed) return true;
  return allowed.split(",").includes(String(userId));
}

// ============================================================
// Webhook
// ============================================================
app.post("/webhook", async (req, res) => {
  try {
    const body = req.body;
    if (body.callback_query) await handleCallback(body.callback_query);
    else if (body.message && body.message.document) await handleDocument(body.message);
    else if (body.message && body.message.text) await handleMessage(body.message);
    res.sendStatus(200);
  } catch (err) {
    console.error("Webhook error:", err);
    res.sendStatus(200);
  }
});

// ============================================================
// Handle file upload (Excel adjustment stok)
// ============================================================
async function handleDocument(message) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  const userName = message.from.first_name + (message.from.last_name ? " " + message.from.last_name : "");

  if (!isAllowed(userId)) {
    await sendMessage(chatId, "⛔ Belum terdaftar. Hubungi admin.");
    return;
  }

  const session = await getSession(chatId);
  if (!session || session.step !== "waiting_adjust_excel") {
    // Dokumen dikirim di luar konteks upload adjustment — abaikan saja
    return;
  }

  if (!isMaster(chatId)) {
    await sendMessage(chatId, "⛔ Hanya master yang bisa upload adjustment stok.");
    await clearSession(chatId);
    return;
  }

  const doc = message.document;
  const fileName = (doc.file_name || "").toLowerCase();
  if (!fileName.endsWith(".xlsx") && !fileName.endsWith(".xls")) {
    await sendMessage(chatId, "❌ Format file harus .xlsx atau .xls. Coba upload ulang.");
    return;
  }

  await sendMessage(chatId, "⏳ Memproses file Excel...");

  try {
    const buffer = await getFileBuffer(doc.file_id);
    await processAdjustmentExcel(chatId, buffer, userName);
  } catch (err) {
    console.error("Excel processing error:", err);
    await sendMessage(chatId, "❌ Gagal memproses file: " + err.message);
    await clearSession(chatId);
  }
}

// ============================================================
// Handle pesan teks
// ============================================================
async function handleMessage(message) {
  const chatId = message.chat.id;
  const userId = message.from.id;
  const userName = message.from.first_name + (message.from.last_name ? " " + message.from.last_name : "");
  const text = message.text.trim();

  if (!isAllowed(userId)) {
    await sendMessage(chatId, "⛔ Belum terdaftar. Hubungi admin.");
    return;
  }

  // Commands
  if (text === "/start") return showMainMenu(chatId, userName);
  if (text === "/laporan") return startReport(chatId);
  if (text === "/status") return showTodayStatus(chatId);
  if (text === "/riwayat") return showHistory(chatId);
  if (text === "/stok") return showStockStatus(chatId);
  if (text === "/box") return showBoxMenu(chatId);
  if (text === "/batal") {
    await clearSession(chatId);
    return sendMessage(chatId, "❌ Dibatalkan. Ketik /start untuk menu.");
  }

  const session = await getSession(chatId);

  if (session) {
    // Material Box (step berawalan bx_)
    if (typeof session.step === "string" && session.step.startsWith("bx_")) {
      const handled = await handleBoxText(chatId, session, text, userName);
      if (handled) return;
    }

    // Input jumlah pemakaian
    if (session.step === "input_quantity") {
      const quantity = parseFloat(text.replace(",", "."));
      if (isNaN(quantity) || quantity <= 0) {
        return sendMessage(chatId, "❌ Angka tidak valid. Contoh: <code>12.5</code>");
      }
      return askDate(chatId, quantity);
    }

    // Input tanggal custom
    if (session.step === "input_date_custom") {
      if (!isValidDate(text)) {
        return sendMessage(chatId, "❌ Format salah. Ketik: <code>2026-08-13</code> (YYYY-MM-DD)");
      }
      return askProject(chatId, text);
    }

    // Input jumlah restock
    if (session.step === "input_restock_qty") {
      const quantity = parseFloat(text.replace(",", "."));
      if (isNaN(quantity) || quantity <= 0) {
        return sendMessage(chatId, "❌ Angka tidak valid. Contoh: <code>225</code>");
      }
      return confirmRestock(chatId, quantity, userName);
    }

    // Input adjustment stok
    if (session.step === "input_adjust") {
      const quantity = parseFloat(text.replace(",", "."));
      if (isNaN(quantity) || quantity < 0) {
        return sendMessage(chatId, "❌ Angka tidak valid. Ketik stok fisik sebenarnya (contoh: <code>150</code>)");
      }
      return confirmAdjustment(chatId, quantity, userName);
    }

    // Tambah project
    if (session.step === "add_project") {
      return saveProject(chatId, text);
    }

    // Nama project baru untuk tujuan transfer
    if (session.step === "input_transfer_new_name") {
      return createTransferTargetAndConfirm(chatId, session.transferSourceId, text);
    }
  }

  await sendMessage(chatId, "🤔 Ketik /start untuk menu.");
}

// ============================================================
// Handle callback
// ============================================================
async function handleCallback(callbackQuery) {
  const chatId = callbackQuery.message.chat.id;
  const userId = callbackQuery.from.id;
  const userName = callbackQuery.from.first_name + (callbackQuery.from.last_name ? " " + callbackQuery.from.last_name : "");
  const data = callbackQuery.data;

  await answerCallback(callbackQuery.id);

  if (!isAllowed(userId)) return sendMessage(chatId, "⛔ Akses ditolak.");

  // Menu utama
  if (data === "menu_utama") return showMainMenu(chatId, userName);
  if (data === "menu_laporan") return startReport(chatId);
  if (data === "menu_status") return showTodayStatus(chatId);
  if (data === "menu_riwayat") return showHistory(chatId);
  if (data === "menu_stok") return showStockStatus(chatId);

  if (data === "menu_bantuan") {
    return sendMessage(chatId,
      `❓ <b>Bantuan</b>\n\n` +
      `<b>Cara pakai:</b>\n` +
      `1. Pilih "Lapor Pemakaian"\n` +
      `2. Pilih supplier\n` +
      `3. Pilih bahan\n` +
      `4. Ketik jumlah\n` +
      `5. Pilih tanggal\n` +
      `6. Pilih project\n` +
      `7. Selesai!\n\n` +
      `/start — Menu | /laporan — Input\n` +
      `/status — Hari ini | /stok — Cek stok\n` +
      `/riwayat — 7 hari | /box — Material Box\n` +
      `/batal — Batalkan`
    );
  }

  if (data === "menu_batal") {
    await clearSession(chatId);
    await sendMessage(chatId, "❌ Dibatalkan.");
    return showMainMenu(chatId, userName);
  }

  // === MATERIAL BOX ===
  if (data.startsWith("bx_")) return handleBoxCallback(chatId, data, userName);

  // === FLOW PEMAKAIAN ===
  if (data.startsWith("supplier_")) {
    return showMaterials(chatId, data.replace("supplier_", ""), 0, "usage");
  }
  if (data.startsWith("page_")) {
    const parts = data.replace("page_", "").split("_");
    const page = parseInt(parts.pop());
    const supplierId = parts.join("_");
    return showMaterials(chatId, supplierId, page, "usage");
  }
  if (data.startsWith("mat_")) {
    return askQuantity(chatId, data.replace("mat_", ""));
  }
  if (data.startsWith("date_")) {
    const dateVal = data.replace("date_", "");
    if (dateVal === "custom") {
      const session = await getSession(chatId);
      if (session) { session.step = "input_date_custom"; await saveSession(chatId, session); }
      return sendMessage(chatId, "📅 Ketik tanggal (format: <code>2026-08-13</code>):");
    }
    return askProject(chatId, dateVal);
  }
  if (data.startsWith("proj_") && !data.startsWith("proj_add") && !data.startsWith("proj_toggle") && !data.startsWith("proj_transfer")) {
    const val = data.replace("proj_", "");
    return confirmAndSave(chatId, parseInt(val), userId, userName);
  }

  // === FLOW RESTOCK ===
  if (data === "menu_restock") {
    return startRestock(chatId);
  }
  if (data.startsWith("rsupplier_")) {
    return showMaterials(chatId, data.replace("rsupplier_", ""), 0, "restock");
  }
  if (data.startsWith("rpage_")) {
    const parts = data.replace("rpage_", "").split("_");
    const page = parseInt(parts.pop());
    const supplierId = parts.join("_");
    return showMaterials(chatId, supplierId, page, "restock");
  }
  if (data.startsWith("rmat_")) {
    return askRestockQuantity(chatId, data.replace("rmat_", ""));
  }

  // === HAPUS DATA (Master) ===
  if (data === "menu_delete") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return showRecentEntries(chatId);
  }
  if (data.startsWith("del_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return deleteEntry(chatId, parseInt(data.replace("del_", "")));
  }

  // === REPORT PER PROJECT (Master) ===
  if (data === "menu_report_project") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return showProjectReport(chatId);
  }
  if (data.startsWith("rproj_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return showProjectDetail(chatId, data.replace("rproj_", ""));
  }

  // === KIRIM REPORT MANUAL (Master) ===
  if (data === "menu_send_report") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    await sendMessage(chatId, "📤 Mengirim report ke grup...");
    const result = await sendDailyReport();
    if (result.success) {
      return sendMessage(chatId, `✅ Report tanggal ${result.date} terkirim ke grup!`);
    } else {
      return sendMessage(chatId, `❌ Gagal: ${result.reason}. Pastikan REPORT_GROUP_ID sudah di-set.`);
    }
  }

  // === ADJUSTMENT STOK (Master) ===
  if (data === "menu_adjust") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return startAdjustment(chatId);
  }
  if (data.startsWith("adjsup_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return showAdjustMaterials(chatId, data.replace("adjsup_", ""));
  }
  if (data.startsWith("adjmat_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return askAdjustQuantity(chatId, data.replace("adjmat_", ""));
  }
  if (data === "menu_adjust_excel") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return startAdjustExcel(chatId);
  }

  // === KELOLA PROJECT (Master) ===
  if (data === "menu_project") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return showProjectMenu(chatId);
  }
  if (data === "proj_add") return startAddProject(chatId);
  if (data === "proj_toggle") return showToggleProjects(chatId);
  if (data.startsWith("toggle_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return toggleProject(chatId, parseInt(data.replace("toggle_", "")));
  }

  // === TRANSFER DATA PROJECT (Master) ===
  if (data === "proj_transfer") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return startTransferProject(chatId);
  }
  if (data.startsWith("transfersrc_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return showTransferTargets(chatId, parseInt(data.replace("transfersrc_", "")));
  }
  if (data.startsWith("transfernew_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return startTransferNewProject(chatId, parseInt(data.replace("transfernew_", "")));
  }
  if (data.startsWith("transfertgt_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    const [sourceId, targetId] = data.replace("transfertgt_", "").split("_").map(Number);
    return confirmTransfer(chatId, sourceId, targetId);
  }
  if (data.startsWith("transferok_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    const [sourceId, targetId] = data.replace("transferok_", "").split("_").map(Number);
    return executeTransfer(chatId, sourceId, targetId);
  }
}

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Bot v3.2.1 running on port ${PORT}`));
