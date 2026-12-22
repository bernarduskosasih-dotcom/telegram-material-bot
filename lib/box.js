const { supabase } = require("./supabase");
const { sendMessage, sendInlineKeyboard } = require("./telegram");
const { saveSession, getSession, clearSession, isMaster } = require("./material");

// ============================================================
// Konstanta
// ============================================================
const TIPE = {
  box_pasir: { label: "Box Pasir", icon: "📦" },
  box_resin: { label: "Box Resin", icon: "🟫" },
  styrofoam: { label: "Styrofoam", icon: "🧊" },
  bubble_wrap: { label: "Bubble Wrap", icon: "🫧" },
};
const TIPE_ORDER = ["box_pasir", "box_resin", "styrofoam", "bubble_wrap"];

const JENIS_LABEL = { MASUK: "➕ Barang Masuk", KELUAR: "➖ Pemakaian", OPNAME: "🔧 Set Stok (opname)" };

// ============================================================
// Helper
// ============================================================
function esc(s) {
  return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function num(n) {
  return String(Math.round(Number(n) * 100) / 100);
}

function parseNumber(text) {
  const v = parseFloat(String(text).trim().replace(",", "."));
  return isNaN(v) ? null : v;
}

// Label singkat item: "49x35x37,5 · Box Blue"
function itemLabel(it) {
  const parts = [];
  if (it.ukuran) parts.push(it.ukuran);
  if (it.keterangan) parts.push(it.keterangan);
  return parts.join(" · ") || "(tanpa nama)";
}

// Baris untuk daftar stok
function itemLine(it) {
  let line = "• ";
  if (it.ukuran && it.keterangan) line += `<b>${esc(it.ukuran)}</b> — ${esc(it.keterangan)}`;
  else if (it.ukuran) line += `<b>${esc(it.ukuran)}</b>`;
  else line += `<b>${esc(it.keterangan || "(tanpa nama)")}</b>`;
  line += `: <b>${num(it.stok)}</b> ${esc(it.satuan)}`;
  if (it.catatan) line += ` <i>(${esc(it.catatan)})</i>`;
  return line;
}

async function getItems(tipe) {
  let q = supabase.from("box_items").select("*").eq("is_active", true).order("id");
  if (tipe) q = q.eq("tipe", tipe);
  const { data, error } = await q;
  if (error) {
    console.error("getItems error:", error);
    return [];
  }
  return data || [];
}

async function getItem(id) {
  const { data } = await supabase.from("box_items").select("*").eq("id", id).single();
  return data || null;
}

function tipeButtons(prefix) {
  const rows = TIPE_ORDER.map((t) => [
    { text: `${TIPE[t].icon} ${TIPE[t].label}`, callback_data: `${prefix}${t}` },
  ]);
  rows.push([{ text: "⬅️ Menu Box", callback_data: "bx_menu" }]);
  return rows;
}

function itemButtons(items, prefix) {
  const rows = items.map((it) => [
    { text: `${itemLabel(it)} (${num(it.stok)})`.slice(0, 60), callback_data: `${prefix}${it.id}` },
  ]);
  rows.push([{ text: "⬅️ Menu Box", callback_data: "bx_menu" }]);
  return rows;
}

async function sendLong(chatId, text) {
  const LIMIT = 3500;
  if (text.length <= LIMIT) return sendMessage(chatId, text);
  let chunk = "";
  for (const line of text.split("\n")) {
    if ((chunk + line + "\n").length > LIMIT) {
      await sendMessage(chatId, chunk);
      chunk = "";
    }
    chunk += line + "\n";
  }
  if (chunk.trim()) await sendMessage(chatId, chunk);
}

// ============================================================
// Pesan stok (dipakai menu dan laporan harian)
// ============================================================
function buildBoxStockMessage(items, tipeFilter) {
  const tipes = tipeFilter ? [tipeFilter] : TIPE_ORDER;
  let msg = tipeFilter ? "" : `📦 <b>Status Stok Box &amp; Kemasan</b>\n\n`;
  for (const t of tipes) {
    const list = items.filter((i) => i.tipe === t);
    msg += `<b>${TIPE[t].icon} ${TIPE[t].label.toUpperCase()}</b>\n`;
    if (list.length === 0) msg += "<i>Belum ada item</i>\n";
    list.forEach((i) => (msg += itemLine(i) + "\n"));
    msg += "\n";
  }
  return msg.trimEnd();
}

async function getBoxStockMessage() {
  const items = await getItems();
  return buildBoxStockMessage(items);
}

// ============================================================
// Menu
// ============================================================
async function showBoxMenu(chatId) {
  await clearSession(chatId);
  const buttons = [
    [
      { text: "📋 Lihat Stok", callback_data: "bx_view" },
      { text: "✏️ Update Stok", callback_data: "bx_upd" },
    ],
    [
      { text: "🧮 Cek Order", callback_data: "bx_chk" },
      { text: "🆕 Tambah Item", callback_data: "bx_add" },
    ],
  ];
  if (isMaster(chatId)) {
    buttons.push([{ text: "🗑️ Nonaktifkan Item", callback_data: "bx_del" }]);
  }
  buttons.push([{ text: "🏠 Menu Utama", callback_data: "menu_utama" }]);
  await sendInlineKeyboard(chatId, "📦 <b>Material Box</b>\n\nStok box pasir, box resin, styrofoam dan bubble wrap.\nPilih menu:", buttons);
}

async function showStockByTipe(chatId, tipe) {
  const items = await getItems(tipe);
  const msg = `<b>📋 STOK ${TIPE[tipe].label.toUpperCase()}</b>\n\n` + buildBoxStockMessage(items, tipe);
  await sendLong(chatId, msg);
  await sendInlineKeyboard(chatId, "Lihat tipe lain?", tipeButtons("bx_view_"));
}

// ============================================================
// Update stok
// ============================================================
async function applyChange(item, jenis, qty, userName) {
  const before = Number(item.stok);
  let after;
  if (jenis === "MASUK") after = before + qty;
  else if (jenis === "KELUAR") after = before - qty;
  else after = qty;

  if (after < 0) return { error: `Stok tidak cukup. Stok sekarang ${num(before)} ${item.satuan}.` };

  const { data, error } = await supabase
    .from("box_items")
    .update({ stok: after, updated_at: new Date().toISOString() })
    .eq("id", item.id)
    .eq("stok", before)
    .select();
  if (error) {
    console.error("applyChange error:", error);
    return { error: "Gagal menyimpan: " + error.message };
  }
  if (!data || data.length === 0) {
    return { error: "Stok baru saja diubah orang lain. Silakan ulangi dari menu." };
  }

  const delta = after - before;
  const { error: logErr } = await supabase.from("box_log").insert({
    item_id: item.id,
    item_label: itemLabel(item),
    jenis,
    qty: delta,
    stok_sebelum: before,
    stok_sesudah: after,
    user_name: userName,
  });
  if (logErr) console.error("box_log insert error:", logErr);

  return { before, after, delta };
}

function deltaText(d) {
  return (d >= 0 ? "+" : "") + num(d);
}

// ============================================================
// Cek order
// ============================================================
async function showCartSummary(chatId, cart, final) {
  if (!cart || cart.length === 0) {
    await sendInlineKeyboard(chatId, "Belum ada item di order ini.", [[{ text: "⬅️ Menu Box", callback_data: "bx_menu" }]]);
    return;
  }
  const items = await getItems();
  const byId = {};
  items.forEach((i) => (byId[i.id] = i));

  let msg = `🧮 <b>${final ? "HASIL CEK ORDER" : "Order sementara"}</b>\n\n`;
  const beli = [];
  for (const c of cart) {
    const it = byId[c.id];
    if (!it) continue;
    const stok = Number(it.stok);
    const kurang = c.need - stok;
    const head = `${TIPE[it.tipe].icon} ${esc(itemLabel(it))}`;
    if (kurang > 0) {
      msg += `❌ ${head}\n   Butuh ${num(c.need)} · Stok ${num(stok)} · <b>KURANG ${num(kurang)}</b> ${esc(it.satuan)}\n`;
      beli.push(`• ${esc(itemLabel(it))} (${TIPE[it.tipe].label}): <b>${num(kurang)}</b> ${esc(it.satuan)}`);
    } else {
      msg += `✅ ${head}\n   Butuh ${num(c.need)} · Stok ${num(stok)} · Sisa ${num(stok - c.need)} ${esc(it.satuan)}\n`;
    }
    msg += "\n";
  }
  if (final) {
    msg += beli.length > 0 ? `🛒 <b>PERLU BELI:</b>\n${beli.join("\n")}` : "🟢 Semua kebutuhan order tercukupi dari stok.";
  }

  const buttons = final
    ? [
        [{ text: "🧮 Cek Order Baru", callback_data: "bx_chk" }],
        [{ text: "⬅️ Menu Box", callback_data: "bx_menu" }],
      ]
    : [
        [{ text: "➕ Tambah Item Lain", callback_data: "bx_chk_more" }],
        [{ text: "✅ Selesai, Lihat Hasil", callback_data: "bx_cdone" }],
        [{ text: "❌ Batal", callback_data: "bx_menu" }],
      ];
  await sendInlineKeyboard(chatId, msg, buttons);
}

// ============================================================
// Handler callback (semua yang berawalan bx_)
// ============================================================
async function handleBoxCallback(chatId, data, userName) {
  if (data === "bx_menu") return showBoxMenu(chatId);

  // --- Lihat stok ---
  if (data === "bx_view") {
    return sendInlineKeyboard(chatId, "📋 <b>Lihat Stok</b>\n\nPilih tipe:", [
      [{ text: "📚 Semua", callback_data: "bx_view_all" }],
      ...tipeButtons("bx_view_"),
    ]);
  }
  if (data === "bx_view_all") {
    const msg = await getBoxStockMessage();
    await sendLong(chatId, msg);
    return sendInlineKeyboard(chatId, "Menu:", [[{ text: "⬅️ Menu Box", callback_data: "bx_menu" }]]);
  }
  if (data.startsWith("bx_view_")) {
    const tipe = data.replace("bx_view_", "");
    if (!TIPE[tipe]) return;
    return showStockByTipe(chatId, tipe);
  }

  // --- Update stok ---
  if (data === "bx_upd") {
    return sendInlineKeyboard(chatId, "✏️ <b>Update Stok</b>\n\nPilih tipe:", tipeButtons("bx_utipe_"));
  }
  if (data.startsWith("bx_utipe_")) {
    const tipe = data.replace("bx_utipe_", "");
    if (!TIPE[tipe]) return;
    const items = await getItems(tipe);
    if (items.length === 0) {
      return sendInlineKeyboard(chatId, "Belum ada item di tipe ini.", [[{ text: "🆕 Tambah Item", callback_data: "bx_add" }, { text: "⬅️ Menu Box", callback_data: "bx_menu" }]]);
    }
    return sendInlineKeyboard(chatId, `✏️ <b>${TIPE[tipe].label}</b>\n\nPilih ukuran (angka dalam kurung = stok):`, itemButtons(items, "bx_uitem_"));
  }
  if (data.startsWith("bx_uitem_")) {
    const item = await getItem(parseInt(data.replace("bx_uitem_", "")));
    if (!item) return sendMessage(chatId, "❌ Item tidak ditemukan.");
    return sendInlineKeyboard(
      chatId,
      `${TIPE[item.tipe].icon} <b>${esc(itemLabel(item))}</b>\nStok sekarang: <b>${num(item.stok)}</b> ${esc(item.satuan)}\n\nMau apa?`,
      [
        [{ text: JENIS_LABEL.MASUK, callback_data: `bx_uact_MASUK_${item.id}` }],
        [{ text: JENIS_LABEL.KELUAR, callback_data: `bx_uact_KELUAR_${item.id}` }],
        [{ text: JENIS_LABEL.OPNAME, callback_data: `bx_uact_OPNAME_${item.id}` }],
        [{ text: "⬅️ Menu Box", callback_data: "bx_menu" }],
      ]
    );
  }
  if (data.startsWith("bx_uact_")) {
    const [jenis, idStr] = data.replace("bx_uact_", "").split("_");
    const item = await getItem(parseInt(idStr));
    if (!item || !JENIS_LABEL[jenis]) return sendMessage(chatId, "❌ Item tidak ditemukan.");
    await saveSession(chatId, { step: "bx_qty", itemId: item.id, jenis });
    const prompt =
      jenis === "OPNAME"
        ? `Ketik <b>stok fisik sebenarnya</b> (contoh: <code>120</code>):`
        : `Ketik jumlah ${jenis === "MASUK" ? "yang masuk" : "yang dipakai"} (contoh: <code>50</code>):`;
    return sendMessage(chatId, `${JENIS_LABEL[jenis]}\n<b>${esc(itemLabel(item))}</b> — stok sekarang ${num(item.stok)} ${esc(item.satuan)}\n\n${prompt}`);
  }

  // --- Cek order ---
  if (data === "bx_chk") {
    await saveSession(chatId, { step: "bx_cart", cart: [] });
    return sendInlineKeyboard(chatId, "🧮 <b>Cek Order</b>\n\nPilih tipe item yang dibutuhkan order:", tipeButtons("bx_ctipe_"));
  }
  if (data === "bx_chk_more") {
    return sendInlineKeyboard(chatId, "🧮 Pilih tipe item berikutnya:", tipeButtons("bx_ctipe_"));
  }
  if (data.startsWith("bx_ctipe_")) {
    const tipe = data.replace("bx_ctipe_", "");
    if (!TIPE[tipe]) return;
    const items = await getItems(tipe);
    if (items.length === 0) return sendMessage(chatId, "Belum ada item di tipe ini.");
    return sendInlineKeyboard(chatId, `🧮 <b>${TIPE[tipe].label}</b>\n\nPilih ukuran (angka dalam kurung = stok):`, itemButtons(items, "bx_citem_"));
  }
  if (data.startsWith("bx_citem_")) {
    const item = await getItem(parseInt(data.replace("bx_citem_", "")));
    if (!item) return sendMessage(chatId, "❌ Item tidak ditemukan.");
    const session = await getSession(chatId);
    const cart = session && Array.isArray(session.cart) ? session.cart : [];
    await saveSession(chatId, { step: "bx_need", itemId: item.id, cart });
    return sendMessage(chatId, `🧮 <b>${esc(itemLabel(item))}</b>\nStok: ${num(item.stok)} ${esc(item.satuan)}\n\nBerapa yang dibutuhkan order? (contoh: <code>100</code>)`);
  }
  if (data === "bx_cdone") {
    const session = await getSession(chatId);
    const cart = session && Array.isArray(session.cart) ? session.cart : [];
    await showCartSummary(chatId, cart, true);
    return clearSession(chatId);
  }

  // --- Tambah item ---
  if (data === "bx_add") {
    return sendInlineKeyboard(chatId, "🆕 <b>Tambah Item</b>\n\nPilih tipe:", tipeButtons("bx_atipe_"));
  }
  if (data.startsWith("bx_atipe_")) {
    const tipe = data.replace("bx_atipe_", "");
    if (!TIPE[tipe]) return;
    await saveSession(chatId, { step: "bx_new_size", tipe });
    const hint = tipe === "bubble_wrap" ? "ketik <code>-</code> kalau tanpa ukuran" : "contoh: <code>49x35x37,5</code> (ketik <code>-</code> kalau tanpa ukuran)";
    return sendMessage(chatId, `🆕 ${TIPE[tipe].label}\n\nKetik <b>ukuran</b> (${hint}):`);
  }

  // --- Nonaktifkan item (master) ---
  if (data === "bx_del") {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    return sendInlineKeyboard(chatId, "🗑️ <b>Nonaktifkan Item</b>\n\nPilih tipe:", tipeButtons("bx_dtipe_"));
  }
  if (data.startsWith("bx_dtipe_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    const tipe = data.replace("bx_dtipe_", "");
    if (!TIPE[tipe]) return;
    const items = await getItems(tipe);
    if (items.length === 0) return sendMessage(chatId, "Belum ada item di tipe ini.");
    return sendInlineKeyboard(chatId, "Pilih item yang mau dinonaktifkan:", itemButtons(items, "bx_ditem_"));
  }
  if (data.startsWith("bx_ditem_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    const item = await getItem(parseInt(data.replace("bx_ditem_", "")));
    if (!item) return sendMessage(chatId, "❌ Item tidak ditemukan.");
    return sendInlineKeyboard(
      chatId,
      `⚠️ Nonaktifkan <b>${esc(itemLabel(item))}</b> (stok ${num(item.stok)} ${esc(item.satuan)})?\n\nItem tidak lagi tampil, riwayatnya tetap tersimpan.`,
      [
        [{ text: "✅ Ya, Nonaktifkan", callback_data: `bx_dok_${item.id}` }],
        [{ text: "❌ Batal", callback_data: "bx_menu" }],
      ]
    );
  }
  if (data.startsWith("bx_dok_")) {
    if (!isMaster(chatId)) return sendMessage(chatId, "⛔ Hanya master.");
    const id = parseInt(data.replace("bx_dok_", ""));
    const { error } = await supabase.from("box_items").update({ is_active: false, updated_at: new Date().toISOString() }).eq("id", id);
    if (error) return sendMessage(chatId, "❌ Gagal: " + error.message);
    await sendMessage(chatId, "✅ Item dinonaktifkan.");
    return showBoxMenu(chatId);
  }
}

// ============================================================
// Handler teks (step berawalan bx_). Return true kalau ditangani.
// ============================================================
async function handleBoxText(chatId, session, text, userName) {
  const step = session.step;

  if (step === "bx_qty") {
    const qty = parseNumber(text);
    const minOk = session.jenis === "OPNAME" ? qty !== null && qty >= 0 : qty !== null && qty > 0;
    if (!minOk) {
      await sendMessage(chatId, "❌ Angka tidak valid. Contoh: <code>50</code>");
      return true;
    }
    const item = await getItem(session.itemId);
    if (!item) {
      await clearSession(chatId);
      await sendMessage(chatId, "❌ Item tidak ditemukan.");
      return true;
    }
    const res = await applyChange(item, session.jenis, qty, userName);
    if (res.error) {
      await sendMessage(chatId, "❌ " + res.error);
      if (res.error.startsWith("Stok tidak cukup")) return true; // biarkan user coba angka lain
      await clearSession(chatId);
      return true;
    }
    await clearSession(chatId);
    await sendInlineKeyboard(
      chatId,
      `✅ <b>${esc(itemLabel(item))}</b> diperbarui\n${num(res.before)} → <b>${num(res.after)}</b> ${esc(item.satuan)} (${deltaText(res.delta)})\noleh: ${esc(userName)}`,
      [
        [{ text: "✏️ Update Lagi", callback_data: "bx_upd" }],
        [{ text: "⬅️ Menu Box", callback_data: "bx_menu" }],
      ]
    );
    return true;
  }

  if (step === "bx_need") {
    const need = parseNumber(text);
    if (need === null || need <= 0) {
      await sendMessage(chatId, "❌ Angka tidak valid. Contoh: <code>100</code>");
      return true;
    }
    const cart = Array.isArray(session.cart) ? session.cart.slice() : [];
    const existing = cart.find((c) => c.id === session.itemId);
    if (existing) existing.need += need;
    else cart.push({ id: session.itemId, need });
    await saveSession(chatId, { step: "bx_cart", cart });
    await showCartSummary(chatId, cart, false);
    return true;
  }

  if (step === "bx_new_size") {
    const ukuran = text.trim() === "-" ? null : text.trim().slice(0, 40);
    await saveSession(chatId, { step: "bx_new_ket", tipe: session.tipe, ukuran });
    await sendMessage(chatId, "Ketik <b>keterangan</b>, misalnya CP apa atau nama boxnya (contoh: <code>CP6, CP9</code>). Ketik <code>-</code> kalau tidak ada:");
    return true;
  }

  if (step === "bx_new_ket") {
    const ket = text.trim() === "-" ? null : text.trim().slice(0, 80);
    if (!session.ukuran && !ket) {
      await sendMessage(chatId, "❌ Ukuran dan keterangan tidak boleh kosong dua-duanya. Ketik keterangan:");
      return true;
    }
    await saveSession(chatId, { step: "bx_new_stok", tipe: session.tipe, ukuran: session.ukuran, keterangan: ket });
    await sendMessage(chatId, "Ketik <b>stok awal</b> (contoh: <code>100</code>):");
    return true;
  }

  if (step === "bx_new_stok") {
    const stok = parseNumber(text);
    if (stok === null || stok < 0) {
      await sendMessage(chatId, "❌ Angka tidak valid. Contoh: <code>100</code>");
      return true;
    }
    // Cek duplikat
    let dq = supabase.from("box_items").select("id").eq("tipe", session.tipe).eq("is_active", true);
    dq = session.ukuran ? dq.eq("ukuran", session.ukuran) : dq.is("ukuran", null);
    dq = session.keterangan ? dq.eq("keterangan", session.keterangan) : dq.is("keterangan", null);
    const { data: dup } = await dq;
    if (dup && dup.length > 0) {
      await clearSession(chatId);
      await sendInlineKeyboard(chatId, "⚠️ Item dengan ukuran dan keterangan yang sama sudah ada. Gunakan Update Stok.", [
        [{ text: "✏️ Update Stok", callback_data: "bx_upd" }],
        [{ text: "⬅️ Menu Box", callback_data: "bx_menu" }],
      ]);
      return true;
    }
    const satuan = session.tipe === "bubble_wrap" ? "roll" : "pcs";
    const { data: created, error } = await supabase
      .from("box_items")
      .insert({ tipe: session.tipe, ukuran: session.ukuran, keterangan: session.keterangan, stok, satuan })
      .select()
      .single();
    if (error) {
      console.error("insert box_items error:", error);
      await clearSession(chatId);
      await sendMessage(chatId, "❌ Gagal menyimpan: " + error.message);
      return true;
    }
    await supabase.from("box_log").insert({
      item_id: created.id,
      item_label: itemLabel(created),
      jenis: "AWAL",
      qty: stok,
      stok_sebelum: 0,
      stok_sesudah: stok,
      user_name: userName,
    });
    await clearSession(chatId);
    await sendInlineKeyboard(chatId, `✅ Item baru tersimpan:\n${TIPE[created.tipe].icon} <b>${esc(itemLabel(created))}</b>: ${num(stok)} ${satuan}`, [
      [{ text: "🆕 Tambah Lagi", callback_data: "bx_add" }],
      [{ text: "⬅️ Menu Box", callback_data: "bx_menu" }],
    ]);
    return true;
  }

  return false;
}

module.exports = { buildBoxStockMessage, showBoxMenu, handleBoxCallback, handleBoxText, getBoxStockMessage, sendLong };
