const TRELLO_API_BASE = "https://api.trello.com/1";
const TRELLO_TOKEN_STORAGE_KEY = "avarias-trello-token";
const trelloSettings = (window.AVARIAS_REMOTE_CONFIG || {}).trello || {};
let trelloDirectoryPromise = null;

// O token nunca vive no código público: ou vem do config (desaconselhado) ou do
// localStorage deste dispositivo, onde é guardado após ser pedido uma vez.
function getTrelloToken() {
  if (trelloSettings.token) return trelloSettings.token;
  try {
    return localStorage.getItem(TRELLO_TOKEN_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function trelloEnabled() {
  return Boolean(trelloSettings.key && getTrelloToken());
}

function requestTrelloToken() {
  const token = window.prompt(
    "Para ativar a sincronização com o Trello neste dispositivo, cole aqui o token de autorização (fica guardado apenas neste browser):"
  );
  if (!token || !token.trim()) return false;
  try {
    localStorage.setItem(TRELLO_TOKEN_STORAGE_KEY, token.trim());
  } catch {
    return false;
  }
  trelloDirectoryPromise = null;
  return true;
}

async function trelloFetch(path, { method = "GET", params = {} } = {}) {
  const query = new URLSearchParams({
    ...params,
    key: trelloSettings.key,
    token: getTrelloToken()
  });
  const response = await fetch(`${TRELLO_API_BASE}${path}?${query}`, { method });
  if (!response.ok) {
    throw new Error(`Trello ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

// Directory de quadros e listas da conta, carregado uma vez por sessão.
async function ensureTrelloDirectory() {
  if (!trelloDirectoryPromise) {
    trelloDirectoryPromise = trelloFetch("/members/me/boards", {
      params: { filter: "open", fields: "name", lists: "open", list_fields: "name" }
    }).catch((error) => {
      trelloDirectoryPromise = null;
      throw error;
    });
  }
  return trelloDirectoryPromise;
}

// Quadros de trabalho no Trello. A coluna "Empresa" da Frota decide o quadro:
// CPSA -> Construções Pragosa, PTSA -> Pragosa Transportes.
// Sem empresa preenchida, procura-se nos dois quadros.
const TRELLO_WORK_BOARDS = ["Construções Pragosa", "Pragosa Transportes"];
const TRELLO_BOARD_BY_COMPANY = {
  CPSA: "Construções Pragosa",
  PTSA: "Pragosa Transportes"
};

function trelloCompanyFor(breakdown) {
  const fleet = (typeof state !== "undefined" && state.fleet) || [];
  const plate = normalizePlate(breakdown.plate);
  const fleetItem = fleet.find((item) =>
    String(item.equipment) === String(breakdown.equipment) ||
    (plate && normalizePlate(item.plate) === plate));
  return fleetItem?.fleetCompany || "";
}

// As listas das viaturas seguem o padrão "003 B | C0815 | L-170277 | Marca | Tipo | Data".
// A correspondência é feita pela matrícula (2.ª coluna da Frota) e, em alternativa,
// pelo n.º de equipamento (1.ª coluna; segmento tipo "C0815"/"T0865").
function findTrelloVehicleList(boards, breakdown) {
  const workBoards = boards.filter((board) => TRELLO_WORK_BOARDS.includes(board.name));
  const preferredName = TRELLO_BOARD_BY_COMPANY[trelloCompanyFor(breakdown)];
  const ordered = preferredName
    ? [...workBoards.filter((b) => b.name === preferredName), ...workBoards.filter((b) => b.name !== preferredName)]
    : workBoards;

  for (const board of ordered) {
    const list = findListOnBoard(board, breakdown);
    if (list) return { board, list };
  }
  return null;
}

function findListOnBoard(board, breakdown) {
  const lists = board.lists || [];
  const plate = normalizePlate(breakdown.plate);
  if (plate) {
    const byPlate = lists.find((list) => normalizePlate(list.name).includes(plate));
    if (byPlate) return byPlate;
  }
  const equipment = String(breakdown.equipment ?? "").trim();
  if (equipment) {
    const byEquipment = lists.find((list) => listSegmentMatchesEquipment(list.name, equipment));
    if (byEquipment) return byEquipment;
  }
  return null;
}

function listSegmentMatchesEquipment(listName, equipment) {
  return String(listName).split("|").some((segment) => {
    const clean = normalizeText(segment).replace(/[^a-z0-9]/g, "");
    const match = clean.match(/^[a-z]{0,2}0*(\d+)$/);
    return match && match[1] === String(Number(equipment));
  });
}

function trelloCardMarker(breakdownId) {
  return `**Avaria:** ${breakdownId}`;
}

function trelloCardTitle(breakdown) {
  const status = breakdown.status === "Concluido" ? "Concluída" : breakdown.status;
  return `🔧 Avaria ${breakdown.type || ""} · ${status}${breakdown.situation ? ` · ${breakdown.situation}` : ""}`;
}

function trelloCardDesc(breakdown) {
  return [
    trelloCardMarker(breakdown.id),
    `**Equipamento:** ${breakdown.equipment || "-"} · ${breakdown.plate || "-"}`,
    `**Estado:** ${breakdown.status}${breakdown.situation ? ` · ${breakdown.situation}` : ""}`,
    `**Data avaria:** ${breakdown.reportedAt || "-"}`,
    `**Entrada oficina:** ${breakdown.workshopEntryAt || "-"}`,
    `**Prev. saída:** ${breakdown.expectedExitAt || "-"}`,
    `**Oficina:** ${breakdown.workshop || breakdown.workshopType || "-"}`,
    `**Motorista:** ${breakdown.driver || "-"}`,
    "",
    breakdown.description || ""
  ].join("\n");
}

async function findTrelloCardOnBoard(boardId, breakdownId) {
  const cards = await trelloFetch(`/boards/${boardId}/cards`, { params: { fields: "name,desc,idList" } });
  return cards.find((card) => card.desc.includes(trelloCardMarker(breakdownId))) || null;
}

async function upsertTrelloCard(target, breakdown, existingCard, note) {
  const params = {
    name: trelloCardTitle(breakdown),
    desc: trelloCardDesc(breakdown),
    due: breakdown.expectedExitAt ? `${breakdown.expectedExitAt}T17:00:00.000Z` : "null",
    dueComplete: breakdown.status === "Concluido" ? "true" : "false"
  };

  let card = existingCard;
  if (!card) {
    card = await trelloFetch("/cards", {
      method: "POST",
      params: { ...params, idList: target.list.id, pos: "top" }
    });
  } else {
    // Não mexe na lista de um cartão existente, para respeitar movimentos manuais no Trello.
    await trelloFetch(`/cards/${card.id}`, { method: "PUT", params });
  }

  if (note) {
    await trelloFetch(`/cards/${card.id}/actions/comments`, { method: "POST", params: { text: note } });
  }
  return card;
}

async function syncBreakdownToTrello(breakdown, note) {
  if (!breakdown || !trelloSettings.key) return;
  if (!trelloEnabled()) {
    showToast("Trello inativo neste dispositivo — clique no botão Trello para ativar.");
    return;
  }
  try {
    const boards = await ensureTrelloDirectory();
    const target = findTrelloVehicleList(boards, breakdown);
    if (!target) {
      showToast(`Trello: sem lista para equip. ${breakdown.equipment || "-"} (${breakdown.plate || "-"}) nos quadros de trabalho.`);
      return;
    }
    const existing = await findTrelloCardOnBoard(target.board.id, breakdown.id);
    await upsertTrelloCard(target, breakdown, existing, note || "");
    showToast(existing
      ? `Cartão Trello atualizado (${target.board.name}).`
      : `Cartão criado no Trello: ${target.board.name}.`);
  } catch (error) {
    console.error(error);
    showToast("Sincronização com o Trello falhou.");
  }
}

// Reafetação de viatura: move o cartão da ocorrência para a lista da NOVA viatura
// (pode mudar de quadro CPSA<->PTSA, via idBoard), atualiza a descrição e comenta.
// Ao contrário de upsertTrelloCard, aqui MOVER de lista é intencional.
async function reassignTrelloCard(breakdown, note) {
  if (!breakdown || !trelloSettings.key) return;
  if (!trelloEnabled()) return; // silencioso se o Trello não estiver ativo neste dispositivo
  try {
    const boards = await ensureTrelloDirectory();
    // O cartão estava na viatura antiga — procura-o nos dois quadros de trabalho pelo marcador.
    let existing = null;
    for (const board of boards.filter((b) => TRELLO_WORK_BOARDS.includes(b.name))) {
      existing = await findTrelloCardOnBoard(board.id, breakdown.id);
      if (existing) break;
    }
    const target = findTrelloVehicleList(boards, breakdown);
    if (!target) {
      showToast(`Trello: sem lista para a nova viatura (${breakdown.plate || "-"}).`);
      return;
    }
    const params = {
      name: trelloCardTitle(breakdown),
      desc: trelloCardDesc(breakdown),
      due: breakdown.expectedExitAt ? `${breakdown.expectedExitAt}T17:00:00.000Z` : "null",
      dueComplete: breakdown.status === "Concluido" ? "true" : "false",
      idList: target.list.id,
      idBoard: target.board.id
    };
    if (existing) {
      await trelloFetch(`/cards/${existing.id}`, { method: "PUT", params });
      if (note) await trelloFetch(`/cards/${existing.id}/actions/comments`, { method: "POST", params: { text: note } });
      showToast(`Cartão Trello movido para ${target.board.name}.`);
    } else {
      const card = await trelloFetch("/cards", { method: "POST", params: { ...params, pos: "top" } });
      if (note) await trelloFetch(`/cards/${card.id}/actions/comments`, { method: "POST", params: { text: note } });
      showToast(`Cartão criado no Trello: ${target.board.name}.`);
    }
  } catch (error) {
    console.error(error);
    showToast("Trello: não foi possível mover o cartão.");
  }
}

async function syncAllBreakdownsToTrello() {
  if (!trelloEnabled() && !requestTrelloToken()) {
    showToast("Sincronização com o Trello não ativada neste dispositivo.");
    return;
  }
  try {
    showToast("A sincronizar com o Trello…");
    const boards = await ensureTrelloDirectory();
    const boardCards = new Map();
    const open = state.breakdowns.filter((item) => item.status !== "Concluido");
    let synced = 0;
    const unmatched = [];

    for (const breakdown of open) {
      const target = findTrelloVehicleList(boards, breakdown);
      if (!target) {
        unmatched.push(`${breakdown.equipment || "-"} (${breakdown.plate || "-"})`);
        continue;
      }
      if (!boardCards.has(target.board.id)) {
        boardCards.set(target.board.id, await trelloFetch(`/boards/${target.board.id}/cards`, { params: { fields: "name,desc,idList" } }));
      }
      const cards = boardCards.get(target.board.id);
      const existing = cards.find((card) => card.desc.includes(trelloCardMarker(breakdown.id))) || null;
      await upsertTrelloCard(target, breakdown, existing, "");
      synced += 1;
    }

    if (unmatched.length) {
      console.warn("Avarias sem lista no Trello:", unmatched);
      showToast(`Trello: ${synced} sincronizadas, ${unmatched.length} sem lista de viatura.`);
    } else {
      showToast(`Trello sincronizado: ${synced} avarias abertas.`);
    }
  } catch (error) {
    console.error(error);
    showToast("Sincronização com o Trello falhou.");
  }
}

// ── Criação de viatura → lista no Trello ──────────────────────────────────
// Cada viatura é uma LISTA no quadro da empresa (CPSA/PTSA), com o nome
// "003 B | C0815 | L-170277 | Marca | Tipo | Data". O formato é copiado das listas
// que já existem no quadro: n.º de ordem seguinte (com o mesmo sufixo e largura),
// prefixo/dígitos do equipamento usados para o mesmo tipo de viatura e o mesmo
// formato de data. Dentro da lista cria-se o cartão do motorista com a etiqueta
// "motorista associado" (a mesma que a importação de motoristas lê).
const TRELLO_LIST_ORDER_RE = /^\s*(\d+)\s*([A-Za-z]{0,3})\s*$/;

function trelloListSegments(name) {
  return String(name || "").split("|").map((segment) => segment.trim());
}

function mostCommon(values) {
  const counts = new Map();
  values.forEach((value) => counts.set(value, (counts.get(value) || 0) + 1));
  let best = null;
  let bestCount = 0;
  counts.forEach((count, value) => {
    if (count > bestCount) { best = value; bestCount = count; }
  });
  return best;
}

function trelloOrderSegment(lists) {
  const parsed = lists
    .map((list) => trelloListSegments(list.name)[0].match(TRELLO_LIST_ORDER_RE))
    .filter(Boolean);
  if (!parsed.length) return "";
  const max = parsed.reduce((acc, m) => (Number(m[1]) > Number(acc[1]) ? m : acc));
  const width = Math.max(3, max[1].length);
  const suffix = mostCommon(parsed.map((m) => m[2]).filter(Boolean)) || "";
  return `${String(Number(max[1]) + 1).padStart(width, "0")}${suffix ? ` ${suffix}` : ""}`;
}

function trelloEquipmentSegment(lists, item) {
  const equipment = String(item.equipment ?? "").trim();
  const number = Number(equipment);
  if (!equipment || !Number.isFinite(number)) return equipment;
  const samples = lists
    .map((list) => {
      const parts = trelloListSegments(list.name);
      const eq = (parts[1] || "").match(/^([A-Za-z]{0,2})(\d+)$/);
      return eq ? { prefix: eq[1], width: eq[2].length, type: normalizeText(parts[4] || "") } : null;
    })
    .filter(Boolean);
  if (!samples.length) return equipment;
  const type = normalizeText(item.description || "");
  const sameType = samples.filter((sample) => type && sample.type === type);
  const pool = sameType.length ? sameType : samples;
  const prefix = mostCommon(pool.map((sample) => sample.prefix)) || "";
  const width = mostCommon(pool.map((sample) => sample.width)) || 4;
  return `${prefix}${String(number).padStart(width, "0")}`;
}

function trelloDateSegment(lists, isoDate) {
  const iso = isoDate || todayISO();
  const [y, m, d] = iso.split("-");
  const formats = lists.map((list) => {
    const last = trelloListSegments(list.name).slice(-1)[0] || "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(last)) return "iso";
    if (/^\d{2}-\d{2}-\d{4}$/.test(last)) return "dmy-";
    if (/^\d{2}\.\d{2}\.\d{4}$/.test(last)) return "dmy.";
    if (/^\d{2}\/\d{2}\/\d{2}$/.test(last)) return "dmy/2";
    if (/^\d{2}\/\d{2}\/\d{4}$/.test(last)) return "dmy/";
    return null;
  }).filter(Boolean);
  switch (mostCommon(formats) || "dmy/") {
    case "iso": return iso;
    case "dmy-": return `${d}-${m}-${y}`;
    case "dmy.": return `${d}.${m}.${y}`;
    case "dmy/2": return `${d}/${m}/${y.slice(2)}`;
    default: return `${d}/${m}/${y}`;
  }
}

function trelloVehicleListName(lists, item) {
  return [
    trelloOrderSegment(lists),
    trelloEquipmentSegment(lists, item),
    item.plate || "",
    item.brand || item.model || "",
    item.description || "",
    trelloDateSegment(lists, item.fleetEntryAt)
  ].filter((segment, index) => index !== 0 || segment).join(" | ");
}

async function createTrelloVehicleList(item, { interactive = false } = {}) {
  if (!item || !trelloSettings.key) return;
  if (!trelloEnabled() && !(interactive && requestTrelloToken())) {
    showToast("Viatura criada só na app: Trello inativo neste dispositivo (botão Trello para ativar).");
    return;
  }
  const boardName = TRELLO_BOARD_BY_COMPANY[item.fleetCompany];
  if (!boardName) {
    showToast("Trello: viatura sem empresa (CPSA/PTSA) — lista não criada.");
    return;
  }
  try {
    const boards = await ensureTrelloDirectory();
    const board = boards.find((b) => b.name === boardName);
    if (!board) {
      showToast(`Trello: quadro "${boardName}" não encontrado.`);
      return;
    }
    board.lists = board.lists || [];

    let list = findListOnBoard(board, item);
    let createdList = false;
    if (!list) {
      list = await trelloFetch("/lists", {
        method: "POST",
        params: { name: trelloVehicleListName(board.lists, item), idBoard: board.id, pos: "bottom" }
      });
      board.lists.push({ id: list.id, name: list.name }); // mantém o directory em cache atualizado
      createdList = true;
    }

    let driverNote = "";
    if (item.driver) {
      const cards = await trelloFetch(`/lists/${list.id}/cards`, { params: { fields: "name,labels" } });
      if (!cards.some(trelloCardHasDriverLabel)) {
        const labels = await trelloFetch(`/boards/${board.id}/labels`, { params: { fields: "name", limit: "1000" } });
        const label = labels.find((l) => normalizeText(l.name || "").includes(TRELLO_DRIVER_LABEL));
        const params = { idList: list.id, name: item.driver, pos: "top" };
        if (label) params.idLabels = label.id;
        await trelloFetch("/cards", { method: "POST", params });
        driverNote = label ? " + cartão do motorista" : " + cartão do motorista (sem etiqueta: não existe no quadro)";
      }
    }

    showToast(createdList
      ? `Trello: lista "${list.name}" criada em ${board.name}${driverNote}.`
      : `Trello: a viatura já tinha lista em ${board.name}${driverNote}.`);
  } catch (error) {
    console.error(error);
    showToast("Trello: não foi possível criar a lista da viatura.");
  }
}

// ── Importação de motoristas ──────────────────────────────────────────────
// Em cada lista de viatura existe um cartão com a etiqueta "motorista associado";
// o TÍTULO desse cartão é o nome do motorista. A correspondência lista↔viatura
// reutiliza findTrelloVehicleList (matrícula / n.º de equipamento).
const TRELLO_DRIVER_LABEL = "motorista associado";

function trelloCardHasDriverLabel(card) {
  return (card.labels || []).some((label) =>
    normalizeText(label.name || "").includes(TRELLO_DRIVER_LABEL));
}

async function importDriversFromTrello() {
  if (!trelloEnabled() && !requestTrelloToken()) {
    showToast("Sincronização com o Trello não ativada neste dispositivo.");
    return;
  }
  try {
    showToast("A importar motoristas do Trello…");
    const boards = await ensureTrelloDirectory();
    const boardCards = new Map();
    const changed = [];
    let withCard = 0;
    const noList = [];
    const noDriverCard = [];

    for (const item of state.fleet) {
      const target = findTrelloVehicleList(boards, item);
      if (!target) {
        noList.push(`${item.equipment || "-"} (${item.plate || "-"})`);
        continue;
      }
      if (!boardCards.has(target.board.id)) {
        boardCards.set(
          target.board.id,
          await trelloFetch(`/boards/${target.board.id}/cards`, {
            params: { fields: "name,idList,labels" }
          })
        );
      }
      const cards = boardCards.get(target.board.id);
      const driverCard = cards.find(
        (card) => card.idList === target.list.id && trelloCardHasDriverLabel(card)
      );
      const driver = (driverCard?.name || "").trim();
      if (!driver) {
        noDriverCard.push(`${item.equipment || "-"} (${item.plate || "-"})`);
        continue;
      }
      withCard += 1;
      if ((item.driver || "") !== driver) {
        const previous = item.driver || "";
        item.driver = driver;
        changed.push({ item, auditEvent: logFleetAudit(item, "driver", previous, driver) });
      }
    }

    saveState();
    render();
    await persistRemoteSafely(async () => {
      for (const { item, auditEvent } of changed) {
        await persistFleetRemote(item);
        await persistAuditRemote(auditEvent);
      }
    });

    if (noDriverCard.length || noList.length) {
      console.warn("Trello — viaturas sem cartão de motorista:", noDriverCard);
      console.warn("Trello — viaturas sem lista:", noList);
    }
    showToast(
      `Trello: ${changed.length} motoristas atualizados · ${withCard} com cartão · ` +
      `${noDriverCard.length} sem cartão · ${noList.length} sem lista.`
    );
  } catch (error) {
    console.error(error);
    showToast("Importação de motoristas do Trello falhou.");
  }
}

if (trelloSettings.key) {
  document.querySelector("#trello-sync-button")?.removeAttribute("hidden");
}
