const MODULE_ID = "deads-man-loot";
const OLD_MODULE_ID = "testmod";

// 100 = предметы без настроенного процента появляются всегда.
// Если хочешь, чтобы появлялись только предметы с явно заданным процентом, поставь 0.
const DEFAULT_DROP_CHANCE = 100;

const openWindows = new Map();
const deathCheckQueue = new Set();
const coinPouchLastUse = new Map();
const coinPouchZeroUpdate = new Map();

let tokenPatchActive = false;

function resolveHtmlElement(source, app = null) {
  if (source instanceof HTMLElement) return source;
  if (source?.[0] instanceof HTMLElement) return source[0];
  if (app?.element instanceof HTMLElement) return app.element;
  if (app?.element?.[0] instanceof HTMLElement) return app.element[0];
  return null;
}

function getFlagDirect(document, scope, key) {
  return document?.flags?.[scope]?.[key];
}

// ============================================================
// Системонезависимые хелперы (PF2e + D&D 5e)
// ============================================================

// PF2e: system.quantity.value, D&D 5e: system.quantity
function getItemQuantity(item) {
  const nested = foundry.utils.getProperty(item, "system.quantity.value");
  if (nested !== undefined && nested !== null && typeof nested !== "object") {
    const n = Number(nested);
    if (Number.isFinite(n)) return n;
  }

  const flat = foundry.utils.getProperty(item, "system.quantity");
  if (flat !== undefined && flat !== null && typeof flat !== "object") {
    const n = Number(flat);
    if (Number.isFinite(n)) return n;
  }

  return 1;
}

class DeadsManLootWindow extends Application {
  constructor(actor, options = {}) {
    options.id = options.id ?? `deads-man-loot-${actor?.id ?? "unknown"}`;
    options.title = options.title ?? "Dead's Man Loot";
    super(options);
    this.actor = actor;
  }

  static get defaultOptions() {
    return foundry.utils.mergeObject(super.defaultOptions, {
      id: "deads-man-loot-window",
      title: "Dead's Man Loot",
      template: `modules/${MODULE_ID}/templates/loot.hbs`,
      classes: ["deads-man-loot", "dml-wow-window"],
      width: 430,
      resizable: true
    });
  }

  getData() {
    if (!this.actor) {
      return { actorName: "", items: [] };
    }

    const items = getVisibleLootItems(this.actor).map(item => {
      const qty = getItemQuantity(item);
      const level = getItemLevel(item);

      return {
        id: item.id,
        name: item.name ?? "Без имени",
        img: item.img ?? "icons/svg/item-bag.svg",
        qty,
        showQty: qty > 1,
        levelLabel: level === null || level === undefined ? null : `Уровень ${level}`,
        rarity: getItemRarity(item)
      };
    });

    return { actorName: this.actor.name ?? "", items };
  }

  async _render(force = false, options = {}) {
    await super._render(force, options);
    this._addHeaderControls();
    this._adjustHeight();
  }

  _adjustHeight() {
    const root = resolveHtmlElement(this.element, this);
    if (!root) return;

    const itemCount = this.actor ? getVisibleLootItems(this.actor).length : 0;

    const baseHeight = 170;
    const perItem = 58;
    const absoluteMax = 680;
    const minHeight = 230;

    let calculated = baseHeight + itemCount * perItem;
    calculated = Math.max(minHeight, Math.min(absoluteMax, calculated));

    const screenLimit = window.innerHeight - 80;
    calculated = Math.min(calculated, screenLimit);

    try {
      this.setPosition({ height: calculated });
    } catch (err) {
      // Если setPosition ещё недоступен — ничего страшного
    }
  }

  activateListeners(html) {
    super.activateListeners(html);

    const root = resolveHtmlElement(html, this);
    if (!root) return;

    root.querySelectorAll(".dml-take").forEach(button => {
      button.addEventListener("click", event => this._onTake(event));
    });
  }

  _addHeaderControls() {
    const root = resolveHtmlElement(this.element, this);
    if (!root) return;

    const header = root.querySelector(".window-header") ?? root.querySelector("header");
    if (!header || header.querySelector(".dml-open-sheet-btn")) return;
    if (!canOpenActorSheet(this.actor)) return;

    const button = document.createElement("a");
    button.className = "dml-open-sheet-btn";
    button.title = "Открыть лист существа";
    button.innerHTML = `<i class="fas fa-user"></i> Лист`;

    button.addEventListener("click", event => {
      event.preventDefault();
      this.actor?.sheet?.render(true);
    });

    const closeButton = findCloseButton(header, root);
    if (closeButton?.parentElement) {
      closeButton.parentElement.insertBefore(button, closeButton);
    } else {
      header.appendChild(button);
    }
  }

  async _onTake(event) {
    event.preventDefault();

    const button = event.currentTarget;
    const itemId = button.dataset.itemId ?? button.closest("[data-item-id]")?.dataset.itemId;
    if (!itemId || !this.actor) return;

    button.disabled = true;

    try {
      await takeLoot(this.actor, itemId);
    } finally {
      button.disabled = false;
      this.render();
    }
  }

  async close(options = {}) {
    if (this.actor?.id && openWindows.get(this.actor.id) === this) {
      openWindows.delete(this.actor.id);
    }
    return super.close(options);
  }
}

function clampPercent(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_DROP_CHANCE;
  return Math.max(0, Math.min(100, Math.round(n)));
}

function getDropChance(item) {
  let raw = getFlagDirect(item, MODULE_ID, "dropChance");
  if (raw === undefined || raw === null || raw === "") {
    raw = getFlagDirect(item, OLD_MODULE_ID, "dropChance");
  }
  if (raw === undefined || raw === null || raw === "") return DEFAULT_DROP_CHANCE;
  return clampPercent(raw);
}

function isLootableItem(item) {
  if (!item) return false;
  if (item.isPhysical === false) return false;

  if (typeof item.isOfType === "function") {
    try {
      if (item.isOfType("physical")) return true;
      if (
        item.isOfType("spell") ||
        item.isOfType("action") ||
        item.isOfType("feat") ||
        item.isOfType("condition") ||
        item.isOfType("effect") ||
        item.isOfType("lore")
      ) {
        return false;
      }
    } catch (err) {
      // ignore
    }
  }

  // Немагические/нефизические типы PF2e и D&D 5e
  const nonPhysicalTypes = new Set([
    "spell", "action", "feat", "condition", "effect", "lore",
    "ancestry", "background", "class", "deity", "heritage",
    "campaignFeature", "campaignEffect", "versatileTrait", "melee", "trait",
    "subclass", "species", "race", "facility", "ritual", "group"
  ]);

  return !nonPhysicalTypes.has(item.type);
}

function getLootRoll(actor) {
  return (
    getFlagDirect(actor, MODULE_ID, "loot") ??
    getFlagDirect(actor, OLD_MODULE_ID, "loot") ??
    null
  );
}

function hasLootRoll(actor) {
  const loot = getLootRoll(actor);
  return !!loot?.rolledAt;
}

function normalizeRarity(value) {
  if (!value) return "common";
  if (typeof value === "string") return value;
  if (typeof value === "object") return value.value ?? value.slug ?? value.id ?? "common";
  return "common";
}

function getItemRarity(item) {
  const rarity =
    item?.rarity ??
    foundry.utils.getProperty(item, "system.traits.rarity.value") ??
    foundry.utils.getProperty(item, "system.traits.rarity") ??
    foundry.utils.getProperty(item, "system.rarity") ??
    "common";
  return normalizeRarity(rarity);
}

function getItemLevel(item) {
  const level =
    item?.level ??
    foundry.utils.getProperty(item, "system.level.value") ??
    null;
  if (level === undefined) return null;
  const n = Number(level);
  if (!Number.isFinite(n)) return null;
  return n;
}

function getVisibleLootItems(actor) {
  if (!actor?.items) return [];
  const loot = getLootRoll(actor);
  if (!loot?.results) return [];

  return actor.items.filter(item => {
    if (!isLootableItem(item)) return false;
    const qty = getItemQuantity(item);
    if (!Number.isFinite(qty) || qty <= 0) return false;
    const result = loot.results[item.id];
    return !!result?.passed;
  }).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? ""));
}

function isDeadOrZeroHp(actor) {
  if (!actor) return false;
  if (actor.isDead === true) return true;

  try {
    if (typeof actor.hasCondition === "function" && actor.hasCondition("dead")) return true;
  } catch (err) {
    // ignore
  }

  if (actor.effects?.some?.(effect => effect.statuses?.has?.("dead"))) return true;
  if (actor.conditions?.some?.(condition => condition?.id === "dead" || condition?.statuses?.has?.("dead"))) return true;

  const hpRaw =
    actor.hitPoints?.value ??
    actor.system?.attributes?.hp?.value ??
    actor.system?.details?.health?.value;

  if (hpRaw !== undefined && hpRaw !== null) {
    const hp = Number(hpRaw);
    if (Number.isFinite(hp) && hp <= 0) return true;
  }

  return false;
}

function shouldManageLootActor(actor) {
  return !!actor && ["character", "npc"].includes(actor.type);
}

function canOpenLoot(actor) {
  if (!shouldManageLootActor(actor)) return false;
  if (!isDeadOrZeroHp(actor)) return false;
  const itemCount = actor.items?.size ?? actor.items?.length ?? 0;
  if (!itemCount) return false;
  return true;
}

function canOpenActorSheet(actor) {
  if (!actor) return false;
  try { if (!actor.sheet) return false; } catch (err) { return false; }
  if (game.user.isGM) return true;
  if (actor.isOwner) return true;
  if (typeof actor.testUserPermission === "function") {
    try { return actor.testUserPermission(game.user, "OBSERVER"); } catch (err) { return false; }
  }
  return false;
}

async function openLootWindow(actor) {
  if (!canOpenLoot(actor)) return;

  let app = openWindows.get(actor.id);
  if (!app) {
    app = new DeadsManLootWindow(actor);
    openWindows.set(actor.id, app);
  }

  app.actor = actor;
  app.render(true);

  if (isDeadOrZeroHp(actor) && !hasLootRoll(actor)) {
    await ensureLootRollForOpening(actor);
    if (hasLootRoll(actor)) app.render();
  }
}

function renderLootWindowByActorId(actorId) {
  if (!actorId) return;
  const app = openWindows.get(actorId);
  if (app) app.render();
}

function getPrimaryGM() {
  return game.users.find(user => user.isGM && user.active);
}

async function rollLootForActor(actor) {
  if (!shouldManageLootActor(actor)) return false;
  if (!isDeadOrZeroHp(actor)) return false;
  if (typeof actor.canUserModify === "function" && !actor.canUserModify(game.user, "update")) return false;

  const results = {};
  const itemCollection = actor.items?.contents ?? actor.items ?? [];

  for (const item of itemCollection) {
    if (!isLootableItem(item)) continue;

    const qty = getItemQuantity(item);
    if (!Number.isFinite(qty) || qty <= 0) continue;

    const chance = getDropChance(item);
    const roll = Math.random() * 100;

    const passed =
      chance >= 100 ? true :
      chance <= 0 ? false :
      roll < chance;

    results[item.id] = {
      chance,
      roll: Math.round(roll * 100) / 100,
      passed
    };
  }

  const hadOldLoot = getFlagDirect(actor, OLD_MODULE_ID, "loot") !== undefined;

  await actor.setFlag(MODULE_ID, "loot", {
    rolledAt: Date.now(),
    results
  });

  if (hadOldLoot) await actor.unsetFlag(OLD_MODULE_ID, "loot");

  return true;
}

async function clearLootRoll(actor) {
  let cleared = false;

  if (getFlagDirect(actor, MODULE_ID, "loot") !== undefined) {
    await actor.unsetFlag(MODULE_ID, "loot");
    cleared = true;
  }

  if (getFlagDirect(actor, OLD_MODULE_ID, "loot") !== undefined) {
    await actor.unsetFlag(OLD_MODULE_ID, "loot");
    cleared = true;
  }

  return cleared;
}

async function manageDeathLootState(actor) {
  if (!shouldManageLootActor(actor)) return;
  if (!game.user.isGM) return;

  const primaryGM = getPrimaryGM();
  if (primaryGM && primaryGM.id !== game.user.id) return;

  if (typeof actor.canUserModify === "function" && !actor.canUserModify(game.user, "update")) return;

  try {
    if (isDeadOrZeroHp(actor)) {
      if (!hasLootRoll(actor)) await rollLootForActor(actor);
    } else {
      if (hasLootRoll(actor)) await clearLootRoll(actor);
    }
  } catch (err) {
    console.error(`${MODULE_ID} | Ошибка при обработке смерти/воскрешения`, err);
  }
}

function scheduleDeathCheck(actor) {
  const id = actor?.id;
  if (!id) return;
  if (deathCheckQueue.has(id)) return;

  deathCheckQueue.add(id);
  const uuid = actor.uuid;

  setTimeout(async () => {
    deathCheckQueue.delete(id);

    let currentActor = actor;
    if (uuid) {
      try { currentActor = await fromUuid(uuid) ?? actor; } catch (err) { currentActor = actor; }
    }

    await manageDeathLootState(currentActor);
  }, 100);
}

async function ensureLootRollForOpening(actor) {
  if (!actor || !isDeadOrZeroHp(actor) || hasLootRoll(actor)) return hasLootRoll(actor);

  const primaryGM = getPrimaryGM();
  const isPrimaryGM = game.user.isGM && (!primaryGM || primaryGM.id === game.user.id);

  if (isPrimaryGM) {
    try {
      return await rollLootForActor(actor);
    } catch (err) {
      console.error(`${MODULE_ID} | Не удалось выполнить бросок добычи`, err);
      return false;
    }
  }

  const hasActiveGM = game.users.some(user => user.isGM && user.active);
  if (!hasActiveGM) {
    ui.notifications.warn("Для броска добычи нужен активный ГМ.");
    return false;
  }

  if (game.socket) {
    game.socket.emit(`module.${MODULE_ID}`, {
      type: "rollLoot",
      actorUuid: actor.uuid
    });
  }

  return false;
}

async function takeLoot(sourceActor, itemId) {
  const item = sourceActor?.items?.get(itemId);
  if (!item) {
    ui.notifications.warn("Предмет уже исчез из трупа.");
    return;
  }

  const targetActor = game.user.character;
  if (!targetActor) {
    ui.notifications.warn("У пользователя не выбран персонаж. Назначь персонажа игроку.");
    return;
  }

  if (targetActor.id === sourceActor.id) {
    ui.notifications.info("Это тот же самый персонаж.");
    return;
  }

  if (!isDeadOrZeroHp(sourceActor)) {
    ui.notifications.warn("Существо не мертво и не имеет 0 ХП.");
    return;
  }

  if (!hasLootRoll(sourceActor)) {
    ui.notifications.warn("Добыча ещё не была рассчитана.");
    return;
  }

  const payload = {
    type: "takeLoot",
    sourceActorUuid: sourceActor.uuid,
    itemId,
    targetActorUuid: targetActor.uuid,
    requestingUserId: game.user.id
  };

  if (game.user.isGM || sourceActor.isOwner) {
    await handleTakeLoot(payload);
    renderLootWindowByActorId(sourceActor.id);
  } else {
    const hasActiveGM = game.users.some(user => user.isGM && user.active);
    if (!hasActiveGM) {
      ui.notifications.error("Нет активного ГМа, который может перенести предмет.");
      return;
    }
    game.socket.emit(`module.${MODULE_ID}`, payload);
    ui.notifications.info("Запрос на перенос предмета отправлен ГМу.");
  }
}

async function handleTakeLoot({ sourceActorUuid, itemId, targetActorUuid }) {
  try {
    const sourceActor = await fromUuid(sourceActorUuid);
    const targetActor = await fromUuid(targetActorUuid);
    const item = sourceActor?.items?.get(itemId);

    if (!sourceActor || !targetActor || !item) {
      console.warn(`${MODULE_ID} | Не удалось найти источник, цель или предмет.`);
      return;
    }

    if (targetActor.id === sourceActor.id) return;
    if (!isDeadOrZeroHp(sourceActor)) return;
    if (!hasLootRoll(sourceActor)) return;

    const visibleLoot = getVisibleLootItems(sourceActor);
    const isItemVisible = visibleLoot.some(lootItem => lootItem.id === itemId);
    if (!isItemVisible) return;

    const itemData = item.toObject();
    delete itemData._id;

    if (foundry.utils.hasProperty(itemData, "system.containerId")) {
      itemData.system.containerId = null;
    }

    if (foundry.utils.hasProperty(itemData, "system.equipped.status")) {
      itemData.system.equipped.status = false;
    }

    if (foundry.utils.hasProperty(itemData, "system.equipped.carried")) {
      itemData.system.equipped.carried = true;
    }

    await targetActor.createEmbeddedDocuments("Item", [itemData]);
    await sourceActor.deleteEmbeddedDocuments("Item", [itemId]);

    if (game.socket) {
      game.socket.emit(`module.${MODULE_ID}`, {
        type: "lootUpdated",
        actorId: sourceActor.id
      });
    }

    renderLootWindowByActorId(sourceActor.id);
  } catch (err) {
    console.error(`${MODULE_ID} | Ошибка переноса предмета`, err);
    ui.notifications.error("Не удалось перенести предмет. Подробности в консоли.");
  }
}

function registerSocket() {
  if (!game.socket) return;

  globalThis.deadsManLoot ??= {};
  if (globalThis.deadsManLoot.socketRegistered) return;
  globalThis.deadsManLoot.socketRegistered = true;

  game.socket.on(`module.${MODULE_ID}`, async data => {
    try {
      if (!data?.type) return;

      if (data.type === "takeLoot") {
        if (!game.user.isGM) return;
        const primaryGM = getPrimaryGM();
        if (primaryGM && primaryGM.id !== game.user.id) return;
        await handleTakeLoot(data);
      }

      if (data.type === "rollLoot") {
        if (!game.user.isGM) return;
        const primaryGM = getPrimaryGM();
        if (primaryGM && primaryGM.id !== game.user.id) return;

        const actor = await fromUuid(data.actorUuid);
        if (actor && isDeadOrZeroHp(actor) && !hasLootRoll(actor)) {
          const rolled = await rollLootForActor(actor);
          if (rolled && game.socket) {
            game.socket.emit(`module.${MODULE_ID}`, {
              type: "lootUpdated",
              actorId: actor.id
            });
          }
        }
      }

      if (data.type === "lootUpdated") {
        renderLootWindowByActorId(data.actorId);
      }
    } catch (err) {
      console.error(`${MODULE_ID} | Ошибка обработки сокета`, err);
    }
  });
}

// ============================================================
// Патч двойного клика по токену
// Патчим РЕАЛЬНЫЙ рантайм-класс токена системы (CONFIG.Token.objectClass),
// а не только базовый Token: системы (PF2e, dnd5e) используют подклассы,
// которые могут переопределять обработчик двойного клика.
// ============================================================
const TOKEN_DOUBLE_CLICK_METHODS = ["_onClickLeft2", "_onDoubleClick"];

function getTokenClasses() {
  const classes = [];

  const configClass = CONFIG?.Token?.objectClass;
  if (configClass) classes.push(configClass);

  const namespaced = foundry?.canvas?.placeables?.Token;
  if (namespaced) classes.push(namespaced);

  // Фоллбэк для старых версий ядра — обращаюсь к глобалу только если больше нечего.
  if (!classes.length) {
    try {
      if (globalThis.Token) classes.push(globalThis.Token);
    } catch (err) {
      // ignore
    }
  }

  return classes;
}

function patchTokenClass(TokenClass) {
  if (!TokenClass?.prototype) return false;
  if (TokenClass.prototype._dmlDoubleClickPatched) return true;

  const methodName = TOKEN_DOUBLE_CLICK_METHODS.find(
    name => typeof TokenClass.prototype[name] === "function"
  );
  if (!methodName) return false;

  const original = TokenClass.prototype[methodName];

  TokenClass.prototype[methodName] = function(event) {
    const actor = this.actor ?? this.document?.actor;

    if (canOpenLoot(actor)) {
      event?.preventDefault?.();
      event?.stopPropagation?.();
      void openLootWindow(actor);
      return;
    }

    return original.call(this, event);
  };

  TokenClass.prototype._dmlDoubleClickPatched = true;
  return true;
}

function patchTokenDoubleClick() {
  let patched = false;

  for (const TokenClass of getTokenClasses()) {
    patched = patchTokenClass(TokenClass) || patched;
  }

  return patched;
}

function handleTokenDoubleClicked(token, event) {
  if (tokenPatchActive) return;

  const actor =
    token?.actor ??
    token?.document?.actor ??
    game.actors?.get(token?.id ?? token?.document?.id);

  if (!canOpenLoot(actor)) return;

  event?.preventDefault?.();
  event?.stopPropagation?.();
  void openLootWindow(actor);

  return false;
}

function scanCurrentSceneDead() {
  if (!game.user.isGM) return;

  const primaryGM = getPrimaryGM();
  if (primaryGM && primaryGM.id !== game.user.id) return;

  const tokens = canvas?.tokens?.placeables;
  if (!tokens) return;

  for (const token of tokens) {
    const actor = token.actor ?? token.document?.actor;
    if (actor) scheduleDeathCheck(actor);
  }
}

// ============================================================
// Поиск кнопки закрытия окна (PF2e / dnd5e / ApplicationV2)
// ============================================================
function findCloseButton(header, root) {
  if (!header) return null;

  const selectors = [
    ".close",
    "[data-action='close']",
    ".window-close",
    "a.header-button.close",
    "button.header-button.close"
  ];

  for (const selector of selectors) {
    const el = header.querySelector(selector);
    if (el) return el;
  }

  // Последний шанс: любая кнопка/ссылка шапки с подписью про закрытие
  const fallback = Array.from(header.querySelectorAll("a, button")).find(el => {
    if (el.classList.contains("deads-man-loot-percent-btn")) return false;
    if (el.classList.contains("dml-open-sheet-btn")) return false;
    const haystack = `${el.title ?? ""} ${el.getAttribute("aria-label") ?? ""} ${el.textContent ?? ""}`;
    return /close|закрыть/i.test(haystack);
  });

  return fallback ?? null;
}

// ============================================================
// PF2e (и другие системы): ИНПУТ ШАНСА В САЙДБАРЕ (под Price)
// ============================================================
function addItemSheetPercentInput(app, html, data) {
  if (!game.user.isGM) return;

  const item = app.document ?? app.item;
  if (!item) return;

  if (typeof item.canUserModify === "function" && !item.canUserModify(game.user, "update")) return;

  const root = resolveHtmlElement(html, app);
  if (!root) return;

  root.querySelectorAll(".deads-man-loot-percent-row").forEach(el => el.remove());

  const chance = getDropChance(item);

  const row = document.createElement("div");
  row.className = "deads-man-loot-percent-row form-group";
  row.innerHTML = `
    <label>Шанс дропа</label>
    <div class="form-fields">
      <input
        type="number"
        class="deads-man-loot-percent-input"
        value="${chance}"
        min="0"
        max="100"
        step="1"
        title="Шанс выпадения предмета (0-100)"
      />
    </div>
  `;

  const input = row.querySelector(".deads-man-loot-percent-input");
  let debounceTimer = null;

  const saveValue = async () => {
    const raw = input.value;
    const value = raw === "" ? DEFAULT_DROP_CHANCE : clampPercent(raw);
    input.value = value;

    try {
      await item.setFlag(MODULE_ID, "dropChance", value);
    } catch (err) {
      console.error(`${MODULE_ID} | Не удалось сохранить шанс`, err);
      ui.notifications.error("Не удалось сохранить процент.");
      input.value = getDropChance(item);
    }
  };

  input.addEventListener("blur", () => {
    clearTimeout(debounceTimer);
    saveValue();
  });

  input.addEventListener("keydown", event => {
    if (event.key === "Enter") {
      event.preventDefault();
      input.blur();
    }
  });

  input.addEventListener("input", () => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      const raw = input.value;
      if (raw !== "" && !isNaN(Number(raw))) saveValue();
    }, 800);
  });

  let inserted = false;

  // PF2e-секции summary
  const summarySections = [
    ".weapon-summary", ".armor-summary", ".equipment-summary",
    ".consumable-summary", ".treasure-summary", ".backpack-summary",
    ".book-summary", ".kit-summary", ".shield-summary"
  ];

  for (const selector of summarySections) {
    const section = root.querySelector(selector);
    if (section) {
      section.appendChild(row);
      inserted = true;
      break;
    }
  }

  // По label "Price" (PF2e и D&D 5e)
  if (!inserted) {
    const priceLabel = Array.from(root.querySelectorAll("label"))
      .find(l => l.textContent.trim() === "Price");
    if (priceLabel) {
      const formGroup = priceLabel.closest(".form-group");
      if (formGroup) {
        formGroup.after(row);
        inserted = true;
      }
    }
  }

  if (!inserted) {
    const sidebar = root.querySelector("aside.sidebar, .sidebar");
    if (sidebar) {
      sidebar.appendChild(row);
      inserted = true;
    }
  }

  if (!inserted) {
    const header = root.querySelector(".window-header") ?? root.querySelector("header");
    if (header) {
      const closeButton = findCloseButton(header, root);
      if (closeButton?.parentElement) closeButton.parentElement.insertBefore(row, closeButton);
      else header.appendChild(row);
    }
  }
}

// ============================================================
// D&D 5e: КНОПКА С ПРОЦЕНТОМ В ХЕДДЕРЕ + ОКНО ВЫБОРА
// ============================================================
function addItemSheetPercentButton(app, html, data) {
  if (!game.user.isGM) return;

  const item = app.document ?? app.item;
  if (!item) return;

  if (typeof item.canUserModify === "function" && !item.canUserModify(game.user, "update")) return;

  const root = resolveHtmlElement(html, app);
  if (!root) return;

  if (root.querySelector(".deads-man-loot-percent-btn")) return;

  const chance = getDropChance(item);

  const button = document.createElement("a");
  button.className = "deads-man-loot-percent-btn";
  button.title = "Шанс выпадения предмета";
  button.innerHTML = `<i class="fas fa-percent"></i> ${chance}%`;

  button.addEventListener("click", async event => {
    event.preventDefault();
    await promptDropChance(item);
    button.innerHTML = `<i class="fas fa-percent"></i> ${getDropChance(item)}%`;
  });

  const header = root.querySelector(".window-header") ?? root.querySelector("header");
  if (!header) return;

  // Встаём НЕПОСРЕДСТВЕННО слева от кнопки закрытия, где бы она ни была вложена.
  const closeButton = findCloseButton(header, root);

  if (closeButton?.parentElement) {
    closeButton.parentElement.insertBefore(button, closeButton);
    return;
  }

  const controls = header.querySelector(".window-controls, .window-actions, .header-buttons");
  if (controls) controls.appendChild(button);
  else header.appendChild(button);
}

async function promptDropChance(item) {
  const current = getDropChance(item);

  const content = `
    <form class="deads-man-loot-drop-chance-form">
      <div class="form-group">
        <label>Процент появления предмета</label>
        <input type="number" name="chance" value="${current}" min="0" max="100" step="1" />
      </div>
      <p class="hint">0 — предмет не показывается, 100 — показывается всегда.</p>
    </form>
  `;

  return new Promise(resolve => {
    let saving = false;

    const dialog = new Dialog(
      {
        title: `Шанс выпадения: ${item.name ?? "предмет"}`,
        content,
        buttons: {
          save: {
            label: "Сохранить",
            callback: async html => {
              saving = true;

              const root = resolveHtmlElement(html);
              const input = root?.querySelector?.('input[name="chance"]');
              const raw = input?.value;

              const value =
                raw === undefined || raw === null || raw === ""
                  ? current
                  : clampPercent(raw);

              try {
                await item.setFlag(MODULE_ID, "dropChance", value);
                resolve(true);
              } catch (err) {
                console.error(`${MODULE_ID} | Не удалось сохранить флаг`, err);
                ui.notifications.error("Не удалось сохранить процент.");
                resolve(false);
              }
            }
          },
          cancel: {
            label: "Отмена",
            callback: () => resolve(false)
          }
        },
        default: "save",
        close: () => {
          if (!saving) resolve(false);
        }
      },
      { width: 360 }
    );

    dialog.render(true);
  });
}

// Диспетчер: в D&D 5e — кнопка в хеддере с окном выбора,
// в PF2e (и остальных системах) — инпут под Price.
function addItemSheetPercentControl(app, html, data) {
  if (game.system?.id === "dnd5e") {
    addItemSheetPercentButton(app, html, data);
  } else {
    addItemSheetPercentInput(app, html, data);
  }
}

// ============================================================
// МЕШОЧЕК МОНЕТ: inline-броски вида [[/r 1d6]]{Gold} в описании
// ============================================================
const COIN_ROLL_REGEX = /\[\[\/r(?:oll)?\s*([^\]]+?)\s*\]\]\s*\{([^}]+)\}/gi;

function parseCoinRolls(description) {
  if (!description) return [];

  const results = [];
  COIN_ROLL_REGEX.lastIndex = 0;

  let match;
  while ((match = COIN_ROLL_REGEX.exec(description)) !== null) {
    const formula = match[1].trim();
    const label = match[2].trim();
    if (formula && label) results.push({ formula, label });
  }

  return results;
}

function getItemDescription(item) {
  return foundry.utils.getProperty(item, "system.description.value") ?? "";
}

function isCoinPouchItem(item) {
  if (!item || item.type !== "consumable") return false;
  return parseCoinRolls(getItemDescription(item)).length > 0;
}

function mapCoinDenomination(label) {
  const s = (label ?? "").trim().toLowerCase();

  if (s.includes("pp") || s.includes("plat") || s.includes("плат")) return "pp";
  if (s.includes("ep") || s.includes("electrum") || s.includes("электр")) return "ep";
  if (s.includes("gp") || s.includes("gold") || s.includes("золот")) return "gp";
  if (s.includes("sp") || s.includes("silver") || s.includes("серебр")) return "sp";
  if (s.includes("cp") || s.includes("copper") || s.includes("медн")) return "cp";

  return "gp";
}

async function addCoinsToActor(actor, denomination, amount) {
  if (!actor || !Number.isFinite(amount) || amount <= 0) return;

  try {
    if (typeof actor.inventory?.addCoins === "function") {
      await actor.inventory.addCoins({ [denomination]: amount });
      return;
    }
  } catch (err) {
    // упадём в ручное обновление ниже
  }

  const path = `system.currency.${denomination}`;
  const current = Number(foundry.utils.getProperty(actor, path) ?? 0) || 0;
  await actor.update({ [path]: current + amount });
}

function shouldProcessPouchEvent(item) {
  const now = Date.now();
  const last = coinPouchLastUse.get(item.id) ?? 0;

  if (now - last < 400) return false;

  coinPouchLastUse.set(item.id, now);
  return true;
}

async function grantCoinsFromPouch(item, actor) {
  if (!item || !actor) return;

  const rolls = parseCoinRolls(getItemDescription(item));
  if (!rolls.length) return;

  const summary = [];

  for (const { formula, label } of rolls) {
    let total = 0;

    try {
      // Тайный бросок: нигде не отображается, просто считаем результат.
      // В v14 evaluate() всегда асинхронный, опция { async } больше не нужна.
      const roll = await new Roll(formula).evaluate();
      total = Math.max(0, Math.floor(Number(roll.total) || 0));
    } catch (err) {
      console.error(`${MODULE_ID} | Не удалось бросить формулу "${formula}"`, err);
      continue;
    }

    const denomination = mapCoinDenomination(label);

    if (total > 0) {
      await addCoinsToActor(actor, denomination, total);
    }

    summary.push(`[${formula}] = ${total} (${label} → ${denomination})`);
  }

  if (summary.length) {
    const gmIds = game.users.filter(u => u.isGM).map(u => u.id);

    if (gmIds.length) {
      ChatMessage.create({
        content:
          `<strong>${item.name}</strong>: ${actor.name} получает монеты (тайный бросок).<br>` +
          summary.join("<br>"),
        whisper: gmIds
      });
    }
  }
}

// ============================================================
// ОТОБРАЖЕНИЕ ШАНСА В ИНВЕНТАРЕ НПС (только для ГМа)
// ============================================================
function getActorFromSheetApp(app) {
  return app?.document ?? app?.actor ?? app?.object ?? null;
}

function getInventoryDisplayMode() {
  try {
    const mode = game.settings.get(MODULE_ID, "inventoryDisplayMode");
    return mode ?? "icon";
  } catch (err) {
    return "icon";
  }
}

function hexToRgba(hex, alpha) {
  const h = String(hex ?? "").replace("#", "").trim();
  let r = 255;
  let g = 255;
  let b = 255;

  if (h.length === 3) {
    r = parseInt(h[0] + h[0], 16);
    g = parseInt(h[1] + h[1], 16);
    b = parseInt(h[2] + h[2], 16);
  } else if (h.length === 6) {
    r = parseInt(h.slice(0, 2), 16);
    g = parseInt(h.slice(2, 4), 16);
    b = parseInt(h.slice(4, 6), 16);
  }

  if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
    return `rgba(255, 255, 255, ${alpha})`;
  }

  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Цвет цифры, цвет/прозрачность подложки и размер шрифта — из настроек модуля.
function getInventoryChanceAppearance() {
  let text = "#000000";
  let background = "#FFFFFF";
  let opacity = 75;
  let fontSize = 10;

  try {
    text = game.settings.get(MODULE_ID, "inventoryChanceTextColor") || text;
    background = game.settings.get(MODULE_ID, "inventoryChanceBackgroundColor") || background;

    const rawOpacity = Number(game.settings.get(MODULE_ID, "inventoryChanceBackgroundOpacity"));
    if (Number.isFinite(rawOpacity)) opacity = rawOpacity;

    const rawSize = Number(game.settings.get(MODULE_ID, "inventoryChanceFontSize"));
    if (Number.isFinite(rawSize) && rawSize > 0) fontSize = rawSize;
  } catch (err) {
    // настройки недоступны — используем значения по умолчанию
  }

  opacity = Math.max(0, Math.min(100, opacity)) / 100;
  fontSize = Math.max(6, Math.min(24, Math.round(fontSize)));

  return {
    text,
    background: hexToRgba(background, opacity),
    fontSize
  };
}

function refreshNpcInventoryBadges() {
  const apps = [
    ...Object.values(ui.windows ?? {}),
    ...Array.from(foundry.applications?.instances?.values?.() ?? [])
  ];

  for (const app of apps) {
    const actor = getActorFromSheetApp(app);
    if (actor?.items && actor.type === "npc") {
      decorateActorInventory(app, null);
    }
  }
}

function findNameElement(row) {
  const nameEl =
    row.querySelector(".item-name .name") ??
    row.querySelector(".item-name") ??
    row.querySelector("h4.name") ??
    row.querySelector("a.name") ??
    row.querySelector(".name");

  if (nameEl) return nameEl;

  const candidates = row.querySelectorAll("span, h4, a, div");
  for (const el of candidates) {
    const text = el.textContent.trim();
    if (
      text.length > 2 &&
      !el.classList.contains("item-controls") &&
      !el.classList.contains("item-image") &&
      !el.classList.contains("item-properties") &&
      !el.querySelector("img") &&
      el.children.length <= 1
    ) {
      return el;
    }
  }

  return null;
}

function findIconElement(row) {
  return (
    row.querySelector(".item-image") ??
    row.querySelector(".item-img") ??
    row.querySelector("[class*='icon']") ??
    row.querySelector("[class*='img']") ??
    row.querySelector("img")
  );
}

function decorateActorInventory(app, html) {
  if (!game.user?.isGM) return;

  const actor = getActorFromSheetApp(app);
  if (!actor?.items || actor.type !== "npc") return;

  const root = resolveHtmlElement(html, app);
  if (!root) return;

  const displayMode = getInventoryDisplayMode();

  setTimeout(() => {
    doDecorateActorInventory(root, actor, displayMode, app);
  }, 200);
}

function doDecorateActorInventory(root, actor, displayMode, app) {
  if (displayMode === "disabled") return;

  const appearance = getInventoryChanceAppearance();

  const rowSelector = ".item[data-item-id], li[data-item-id], tr[data-item-id]";
  let candidates = root.querySelectorAll(rowSelector);
  if (!candidates.length) candidates = root.querySelectorAll("[data-item-id]");

  const rows = new Set();
  candidates.forEach(el => {
    const row = el.closest(rowSelector) ?? el.closest("[data-item-id]");
    if (row?.dataset?.itemId) rows.add(row);
  });

  root._dmlAnnotating = true;

  for (const row of rows) {
    const item = actor.items.get(row.dataset.itemId);

    row.querySelectorAll(".dml-inv-chance").forEach(b => b.remove());
    row.querySelectorAll(".dml-inv-chance-text").forEach(l => l.remove());

    if (!item || !isLootableItem(item)) continue;

    const qty = getItemQuantity(item);
    if (!Number.isFinite(qty) || qty <= 0) continue;

    const chance = getDropChance(item);

    if (displayMode === "name") {
      const nameEl = findNameElement(row);
      if (nameEl) {
        const existing = nameEl.querySelector(".dml-inv-chance-text");
        if (existing) existing.remove();

        const label = document.createElement("span");
        label.className = "dml-inv-chance-text";
        label.textContent = ` (${chance}%)`;
        label.title = `Шанс выпадения: ${chance}%`;
        label.dataset.default = String(chance === DEFAULT_DROP_CHANCE);
        label.style.color = appearance.text;
        label.style.backgroundColor = appearance.background;
        label.style.fontSize = `${appearance.fontSize}px`;
        nameEl.appendChild(label);
      }
    } else if (displayMode === "icon") {
      const iconEl = findIconElement(row);
      if (iconEl) {
        let iconParent = iconEl.closest(".item-image, .item-img, [class*='icon'], [class*='img']");
        // В <img> нельзя класть детей — берём родителя
        if (!iconParent) {
          iconParent = iconEl.tagName === "IMG" ? iconEl.parentElement : iconEl;
        }
        if (!iconParent) continue;

        const badge = document.createElement("span");
        badge.className = "dml-inv-chance";
        badge.textContent = `${chance}%`;
        badge.title = `Шанс выпадения: ${chance}%`;
        badge.dataset.default = String(chance === DEFAULT_DROP_CHANCE);
        badge.style.color = appearance.text;
        badge.style.backgroundColor = appearance.background;
        badge.style.fontSize = `${appearance.fontSize}px`;
        iconParent.appendChild(badge);

        if (window.getComputedStyle(iconParent).position === "static") {
          iconParent.style.position = "relative";
        }
      }
    }
  }

  setTimeout(() => { root._dmlAnnotating = false; }, 0);
  watchActorInventory(app, root);
}

function watchActorInventory(app, root) {
  if (root._dmlInventoryObserver) return;

  let timer = null;

  const observer = new MutationObserver(mutations => {
    if (!game.user?.isGM) return;
    if (root._dmlAnnotating) return;

    const relevant = mutations.some(mutation => {
      if (!mutation.addedNodes?.length) return false;
      return Array.from(mutation.addedNodes).some(node => {
        if (node.nodeType !== 1) return false;
        return !(
          node instanceof HTMLElement &&
          (
            node.classList?.contains("dml-inv-chance") ||
            node.classList?.contains("dml-inv-chance-text")
          )
        );
      });
    });

    if (!relevant) return;

    clearTimeout(timer);
    timer = setTimeout(() => {
      const displayMode = getInventoryDisplayMode();
      const actor = getActorFromSheetApp(app);
      if (actor?.items && actor.type === "npc") {
        doDecorateActorInventory(root, actor, displayMode, app);
      }
    }, 100);
  });

  observer.observe(root, { childList: true, subtree: true });
  root._dmlInventoryObserver = observer;
}

function cleanupActorInventoryObserver(app, html) {
  const root = resolveHtmlElement(html, app);
  if (!root) return;
  root._dmlInventoryObserver?.disconnect?.();
  delete root._dmlInventoryObserver;
}

// ============================================================
// ХУКИ
// ============================================================
Hooks.once("init", () => {
  console.log(`${MODULE_ID} | Загрузка модуля`);

  game.settings.register(MODULE_ID, "inventoryDisplayMode", {
    name: "Отображение шанса выпадения в инвентаре НПС",
    hint: "Как показывать процент выпадения предмета в листе НПС (только для ГМ)",
    scope: "world",
    config: true,
    type: String,
    default: "icon",
    choices: {
      "name": "В скобках после названия",
      "icon": "Справа-снизу в иконке предмета",
      "disabled": "Отключить"
    }
  });

  game.settings.register(MODULE_ID, "inventoryChanceTextColor", {
    name: "Цвет цифры шанса выпадения",
    hint: "Цвет текста процента в инвентаре НПС (видит только ГМ)",
    scope: "world",
    config: true,
    type: String,
    inputType: "color",
    default: "#000000",
    onChange: () => refreshNpcInventoryBadges()
  });

  game.settings.register(MODULE_ID, "inventoryChanceBackgroundColor", {
    name: "Цвет подложки шанса выпадения",
    hint: "Цвет фона под процентом в инвентаре НПС (видит только ГМ)",
    scope: "world",
    config: true,
    type: String,
    inputType: "color",
    default: "#FFFFFF",
    onChange: () => refreshNpcInventoryBadges()
  });

  game.settings.register(MODULE_ID, "inventoryChanceBackgroundOpacity", {
    name: "Прозрачность подложки шанса (0–100)",
    hint: "0 — подложка невидима, 100 — полностью непрозрачная",
    scope: "world",
    config: true,
    type: Number,
    default: 75,
    range: { min: 0, max: 100, step: 1 },
    onChange: () => refreshNpcInventoryBadges()
  });

  game.settings.register(MODULE_ID, "inventoryChanceFontSize", {
    name: "Размер надписи шанса выпадения",
    hint: "Размер шрифта процента в инвентаре НПС, в пикселях (видит только ГМ)",
    scope: "world",
    config: true,
    type: Number,
    default: 10,
    range: { min: 6, max: 24, step: 1 },
    onChange: () => refreshNpcInventoryBadges()
  });

  game.deadsManLoot = {
    openLootWindow,
    getDropChance,
    getVisibleLootItems,
    getLootRoll,
    hasLootRoll,
    grantCoinsFromPouch,
    isCoinPouchItem
  };
});

Hooks.once("ready", () => {
  tokenPatchActive = patchTokenDoubleClick();
  registerSocket();
  console.log(`${MODULE_ID} | ready, token double-click patch active: ${tokenPatchActive}`);
});

Hooks.on("canvasReady", () => {
  if (!tokenPatchActive) tokenPatchActive = patchTokenDoubleClick();
  scanCurrentSceneDead();
});

Hooks.on("tokenDoubleClicked", handleTokenDoubleClicked);

const ITEM_SHEET_HOOKS = [
  "renderItemSheet",
  "renderItemSheetPF2e",
  "renderItemSheetV2",
  "renderItemSheetPF2eV2",
  "renderItemSheet5e"
];

for (const hookName of ITEM_SHEET_HOOKS) {
  Hooks.on(hookName, addItemSheetPercentControl);
}

// Дополнительная страховка для ApplicationV2.
Hooks.on("renderApplicationV2", (app, html, context) => {
  const isItemSheet = app?.document?.documentName === "Item" || app?.item;
  if (isItemSheet) addItemSheetPercentControl(app, html, context);
});

const ACTOR_SHEET_HOOKS = [
  "renderActorSheet",
  "renderActorSheetPF2e",
  "renderActorSheetV2",
  "renderActorSheetPF2eV2",
  "renderNPCSheet",
  "renderActorSheetPF2eNPC",
  "renderActorSheet5e"
];

for (const hookName of ACTOR_SHEET_HOOKS) {
  Hooks.on(hookName, decorateActorInventory);
}

// Дополнительная страховка для ApplicationV2.
Hooks.on("renderApplicationV2", (app, element) => {
  const actor = getActorFromSheetApp(app);
  if (actor?.items && actor.type === "npc") decorateActorInventory(app, element);
});

const ACTOR_CLOSE_HOOKS = [
  "close",
  "closeApplication",
  "closeActorSheet",
  "closeActorSheetV2",
  "closeActorSheetPF2e",
  "closeActorSheetPF2eV2",
  "closeActorSheet5e"
];

for (const hookName of ACTOR_CLOSE_HOOKS) {
  Hooks.on(hookName, cleanupActorInventoryObserver);
}

Hooks.on("updateActor", (actor, changes, options, userId) => {
  const flags = changes?.flags;

  if (
    flags &&
    (
      flags?.[MODULE_ID]?.loot !== undefined ||
      flags?.[OLD_MODULE_ID]?.loot !== undefined
    )
  ) {
    renderLootWindowByActorId(actor.id);
  }

  scheduleDeathCheck(actor);
});

Hooks.on("createItem", item => {
  const actor = item.parent;
  if (!actor) return;
  renderLootWindowByActorId(actor.id);
  scheduleDeathCheck(actor);
});

Hooks.on("deleteItem", item => {
  const actor = item.parent;
  if (!actor) return;

  renderLootWindowByActorId(actor.id);
  scheduleDeathCheck(actor);

  // Мешочек монет: предмет удалился сразу (auto-destroy / последнее использование),
  // без предварительного обновления количества.
  if (!isCoinPouchItem(item)) return;

  // Не начисляем, если предмет просто уносят с трупа или чистят инвентарь мёртвого.
  if (isDeadOrZeroHp(actor)) return;

  const zeroAt = coinPouchZeroUpdate.get(item.id) ?? 0;
  if (Date.now() - zeroAt < 2000) return; // уже начислили через preUpdateItem

  if (!shouldProcessPouchEvent(item)) return;

  void grantCoinsFromPouch(item, actor);
});

Hooks.on("updateItem", (item, changes) => {
  const flags = changes?.flags;

  if (
    flags &&
    (
      flags?.[MODULE_ID]?.dropChance !== undefined ||
      flags?.[OLD_MODULE_ID]?.dropChance !== undefined
    )
  ) {
    if (game.user.isGM) {
      // Не перерисовываем лист, если ГМ сейчас печатает в нашем инпуте,
      // чтобы не терять фокус при автосохранении.
      const active = document.activeElement;
      const typingInOurInput = active?.classList?.contains("deads-man-loot-percent-input");
      if (!typingInOurInput) item.sheet?.render?.();
    }

    if (item.parent) {
      renderLootWindowByActorId(item.parent.id);
      scheduleDeathCheck(item.parent);
    }
  }
});

// Расход мешочка: PF2e / D&D 5e уменьшили quantity или uses => предмет применили.
Hooks.on("preUpdateItem", (item, changes) => {
  if (!isCoinPouchItem(item)) return;

  let used = false;

  // PF2e: system.quantity.value, D&D 5e: system.quantity
  const qtyPaths = ["system.quantity.value", "system.quantity"];

  for (const path of qtyPaths) {
    const oldRaw = foundry.utils.getProperty(item, path);
    const newRaw = foundry.utils.getProperty(changes, path);

    if (oldRaw === undefined || newRaw === undefined) continue;
    if (typeof oldRaw === "object" || typeof newRaw === "object") continue;

    const oldV = Number(oldRaw);
    const newV = Number(newRaw);

    if (!Number.isFinite(oldV) || !Number.isFinite(newV)) continue;

    if (newV < oldV) {
      used = true;
      if (newV === 0) coinPouchZeroUpdate.set(item.id, Date.now());
    }
  }

  const oldUses = Number(foundry.utils.getProperty(item, "system.uses.value") ?? NaN);
  const newUsesRaw = foundry.utils.getProperty(changes, "system.uses.value");

  if (newUsesRaw !== undefined && Number.isFinite(oldUses) && Number(newUsesRaw) < oldUses) {
    used = true;
  }

  if (!used) return;

  if (!shouldProcessPouchEvent(item)) return;

  void grantCoinsFromPouch(item, item.parent);
});

Hooks.on("deleteActor", actor => {
  const app = openWindows.get(actor.id);
  if (app) app.close();
});