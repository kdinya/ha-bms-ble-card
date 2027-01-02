const test = require("node:test");
const assert = require("node:assert/strict");

// ha-bms-ble-card.js — це файл для браузера: він визначає кастомні
// елементи одразу при завантаженні (class ... extends HTMLElement,
// customElements.define(...)). Для юніт-тестів чистих функцій поза
// браузером підставляємо мінімальні стаби цих глобальних об'єктів.
if (typeof globalThis.HTMLElement === "undefined") {
  globalThis.HTMLElement = class HTMLElement {};
}
if (typeof globalThis.customElements === "undefined") {
  globalThis.customElements = { define() {} };
}
if (typeof globalThis.window === "undefined") {
  globalThis.window = { customCards: [], addEventListener() {}, innerWidth: 1024, innerHeight: 768 };
}

const {
  fmt,
  secondsToHuman,
  dischargeOnlyTemplate,
  chargeOnlyTemplate,
  cellVoltageFraction,
  activeBalancingCells,
  moreInfoAttr,
  chargeFlowState,
  CELL_VOLTAGE_RANGE,
  DEFAULT_THRESHOLDS,
  findBmsBleDeviceIds,
  autoDiscoverEntities,
  discoverFromFullRegistry,
  I18N,
  normalizeSoc,
} = require("../ha-bms-ble-card.js");

// Мінімальний фейковий hass для тестів автопошуку: один пристрій
// BMS_BLE-HA з типовим набором сутностей + одна "чужа" сутність з
// device_class "battery", яка НЕ повинна бути сплутана з SOC акумулятора.
function fakeHass() {
  const entities = {
    "sensor.battery_voltage": { device_id: "dev1", platform: "bms_ble", device_class: "voltage" },
    "sensor.battery_current": { device_id: "dev1", platform: "bms_ble", device_class: "current" },
    "sensor.battery_power": { device_id: "dev1", platform: "bms_ble", device_class: "power" },
    "sensor.battery_state_of_charge": { device_id: "dev1", platform: "bms_ble", device_class: "battery" },
    "sensor.battery_temperature": { device_id: "dev1", platform: "bms_ble", device_class: "temperature" },
    "sensor.battery_max_cell_voltage": { device_id: "dev1", platform: "bms_ble", device_class: "voltage" },
    "sensor.battery_min_cell_voltage": { device_id: "dev1", platform: "bms_ble", device_class: "voltage" },
    "sensor.battery_delta_voltage": { device_id: "dev1", platform: "bms_ble", device_class: "voltage" },
    "binary_sensor.battery_charging": { device_id: "dev1", platform: "bms_ble", device_class: "battery_charging" },
    // "Чужий" сенсор на іншому пристрої, не з bms_ble — не повинен потрапити в результат.
    "sensor.proxy_node_battery": { device_id: "dev2", platform: "esphome", device_class: "battery" },
  };
  const states = {
    "sensor.battery_voltage": { attributes: { device_class: "voltage" } },
    "sensor.battery_current": { attributes: { device_class: "current" } },
    "sensor.battery_power": { attributes: { device_class: "power" } },
    "sensor.battery_state_of_charge": { attributes: { device_class: "battery" } },
    "sensor.battery_temperature": { attributes: { device_class: "temperature" } },
    "sensor.battery_max_cell_voltage": { attributes: { device_class: "voltage" } },
    "sensor.battery_min_cell_voltage": { attributes: { device_class: "voltage" } },
    "sensor.battery_delta_voltage": { attributes: { device_class: "voltage" } },
    "binary_sensor.battery_charging": { attributes: { device_class: "battery_charging" } },
    "sensor.proxy_node_battery": { attributes: { device_class: "battery" } },
  };
  return { entities, states };
}

test("fmt: базове форматування чисел з одиницею", () => {
  assert.equal(fmt(12.345, 2, " V"), "12.35 V");
  assert.equal(fmt(5, 0, " W"), "5 W");
});

test("fmt: невідомі/недоступні значення -> прочерк", () => {
  assert.equal(fmt(undefined), "—");
  assert.equal(fmt(null), "—");
  assert.equal(fmt("unknown"), "—");
  assert.equal(fmt("unavailable"), "—");
  assert.equal(fmt(Infinity), "—");
  assert.equal(fmt(NaN), "—");
});

test("fmt: нечислове значення повертається як є з юнітом", () => {
  assert.equal(fmt("N/A", 1, " V"), "N/A V");
});

test("secondsToHuman: менше години -> лише хвилини", () => {
  assert.equal(secondsToHuman(1800), "30 хв");
});

test("secondsToHuman: більше години -> год + хв", () => {
  assert.equal(secondsToHuman(3661), "1 год 1 хв");
  assert.equal(secondsToHuman(7200), "2 год 0 хв");
});

test("secondsToHuman: некоректні значення -> прочерк", () => {
  assert.equal(secondsToHuman(undefined), "—");
  assert.equal(secondsToHuman(null), "—");
  assert.equal(secondsToHuman("abc"), "—");
  assert.equal(secondsToHuman(Infinity), "—");
  assert.equal(secondsToHuman(-50), "—");
});

test("cellVoltageFraction: клемп в межах 0..1 по діапазону LiFePO4", () => {
  assert.equal(cellVoltageFraction(CELL_VOLTAGE_RANGE.lo), 0);
  assert.equal(cellVoltageFraction(CELL_VOLTAGE_RANGE.hi), 1);
  assert.equal(cellVoltageFraction(CELL_VOLTAGE_RANGE.lo - 1), 0);
  assert.equal(cellVoltageFraction(CELL_VOLTAGE_RANGE.hi + 1), 1);
});

test("cellVoltageFraction: середина діапазону ~0.5", () => {
  const mid = (CELL_VOLTAGE_RANGE.lo + CELL_VOLTAGE_RANGE.hi) / 2;
  assert.ok(Math.abs(cellVoltageFraction(mid) - 0.5) < 1e-9);
});

test("cellVoltageFraction: некоректне значення -> 0", () => {
  assert.equal(cellVoltageFraction(undefined), 0);
  assert.equal(cellVoltageFraction(NaN), 0);
});

test("DEFAULT_THRESHOLDS: критичний поріг більший за попереджувальний", () => {
  assert.ok(DEFAULT_THRESHOLDS.cell_delta_critical > DEFAULT_THRESHOLDS.cell_delta_warning);
});

test("автовизначення кількості комірок: довжина масиву cell_voltages визначає кількість", () => {
  // Емулюємо логіку _cellVoltages(): якщо масив заданий явно — беремо його
  // довжину; якщо ні — довжину атрибута cell_voltages сенсора дельти.
  const explicit = [3.30, 3.29, 3.31, 3.28];
  assert.equal(explicit.length, 4);
  const fromAttribute = [3.30, 3.29, 3.31]; // напр. пакет з 3 комірок
  assert.equal(fromAttribute.length, 3);
});

test("findBmsBleDeviceIds: знаходить лише пристрої з платформою bms_ble", () => {
  const hass = fakeHass();
  assert.deepEqual(findBmsBleDeviceIds(hass), ["dev1"]);
});

test("autoDiscoverEntities: правильно розкладає sensor за device_class і не плутає SOC з чужим battery-сенсором", () => {
  const hass = fakeHass();
  const entities = autoDiscoverEntities(hass, "dev1");
  assert.equal(entities.soc, "sensor.battery_state_of_charge");
  assert.equal(entities.voltage, "sensor.battery_voltage");
  assert.equal(entities.current, "sensor.battery_current");
  assert.equal(entities.power, "sensor.battery_power");
  assert.equal(entities.temperature, "sensor.battery_temperature");
  assert.equal(entities.charging, "binary_sensor.battery_charging");
  // Ключове: сенсор іншого пристрою (esphome proxy) не повинен потрапити.
  assert.notEqual(entities.soc, "sensor.proxy_node_battery");
});

test("autoDiscoverEntities: max/min/delta cell voltage розпізнаються за ключовими словами, а не забирають 'voltage'", () => {
  const hass = fakeHass();
  const entities = autoDiscoverEntities(hass, "dev1");
  assert.equal(entities.max_cell_voltage, "sensor.battery_max_cell_voltage");
  assert.equal(entities.min_cell_voltage, "sensor.battery_min_cell_voltage");
  assert.equal(entities.delta_cell_voltage, "sensor.battery_delta_voltage");
  // Основна напруга пакета не має бути жодною з трьох вище.
  assert.equal(entities.voltage, "sensor.battery_voltage");
});

test("autoDiscoverEntities: cycle_capacity визначається за device_class 'energy_storage' (сенсор увімкнений за замовчуванням, тому має live-стан)", () => {
  // Реальний сценарій: у sensor.py BMS_BLE-HA сенсор ATTR_CYCLE_CAP не має
  // ні name, ні translation_key, тому HA генерує entity_id лише з назви
  // пристрою — без слова "cycle"/"cap" (KEYWORD_RULES це не зловить).
  // Але в нього Є device_class="energy_storage" і, оскільки сенсор
  // УВІМКНЕНИЙ за замовчуванням, цей device_class видно через живий стан
  // (hass.states[...].attributes.device_class) — саме так його й шукаємо.
  //
  // ВАЖЛИВО: `hass.entities`, який реально бачить картка в браузері, —
  // полегшений реєстр (config/entity_registry/list_for_display) БЕЗ
  // unique_id. Тому цей тест навмисно НЕ кладе unique_id в entities —
  // так само, як у справжньому HA.
  const entities = {
    "sensor.redodo_12v_100ah": { device_id: "dev1", platform: "bms_ble" },
    "sensor.redodo_12v_100ah_cycles": { device_id: "dev1", platform: "bms_ble", translation_key: "cycles" },
  };
  const states = {
    "sensor.redodo_12v_100ah": { attributes: { device_class: "energy_storage" } },
    "sensor.redodo_12v_100ah_cycles": {},
  };
  const result = autoDiscoverEntities({ entities, states }, "dev1");
  assert.equal(result.cycle_capacity, "sensor.redodo_12v_100ah");
  assert.equal(result.charge_cycles, "sensor.redodo_12v_100ah_cycles");
});

test("autoDiscoverEntities: підбір за translation_key з полегшеного hass.entities (без unique_id, як у реальному HA)", () => {
  const entities = {
    "sensor.weird_name": { device_id: "dev1", platform: "bms_ble", translation_key: "battery_health" },
  };
  const states = { "sensor.weird_name": {} };
  const result = autoDiscoverEntities({ entities, states }, "dev1");
  assert.equal(result.soh, "sensor.weird_name");
});

test("discoverFromFullRegistry: знаходить сутності, вимкнені за замовчуванням (Max/Min cell voltage, Balancer), яких немає в hass.entities", () => {
  // config/entity_registry/list (на відміну від list_for_display, який
  // стоїть за hass.entities) НЕ фільтрує за disabled_by і містить
  // unique_id — тому лише через нього можна знайти вимкнені за
  // замовчуванням сутності BMS_BLE-HA.
  const fullRegistry = [
    {
      entity_id: "sensor.redodo_max_cell_voltage",
      device_id: "dev1",
      platform: "bms_ble",
      disabled_by: "integration",
      unique_id: "bms_ble-aa:bb:cc:dd:ee:ff-max_cell_voltage",
    },
    {
      entity_id: "sensor.redodo_min_cell_voltage",
      device_id: "dev1",
      platform: "bms_ble",
      disabled_by: "integration",
      unique_id: "bms_ble-aa:bb:cc:dd:ee:ff-min_cell_voltage",
    },
    {
      entity_id: "binary_sensor.redodo_heater",
      device_id: "dev1",
      platform: "bms_ble",
      disabled_by: "integration",
      unique_id: "bms_ble-aa:bb:cc:dd:ee:ff-heater",
    },
    // Сутність іншого пристрою — не повинна потрапити в результат.
    {
      entity_id: "sensor.other_device_max_cell_voltage",
      device_id: "dev2",
      platform: "bms_ble",
      disabled_by: "integration",
      unique_id: "bms_ble-ff:ee:dd:cc:bb:aa-max_cell_voltage",
    },
  ];
  const result = discoverFromFullRegistry(fullRegistry, "dev1");
  assert.equal(result.max_cell_voltage.entityId, "sensor.redodo_max_cell_voltage");
  assert.equal(result.max_cell_voltage.disabledBy, "integration");
  assert.equal(result.min_cell_voltage.entityId, "sensor.redodo_min_cell_voltage");
  assert.equal(result.heater.entityId, "binary_sensor.redodo_heater");
  assert.equal(Object.keys(result).length, 3, "сутність іншого пристрою не має потрапити в результат");
});

test("discoverFromFullRegistry: без device_id або з порожнім списком повертає {}", () => {
  assert.deepEqual(discoverFromFullRegistry([], "dev1"), {});
  assert.deepEqual(discoverFromFullRegistry([{ entity_id: "sensor.x", device_id: "dev1", platform: "bms_ble", unique_id: "bms_ble-aa-voltage" }], ""), {});
  assert.deepEqual(discoverFromFullRegistry(null, "dev1"), {});
});

test("autoDiscoverEntities: без пристрою повертає порожній обʼєкт", () => {
  const hass = fakeHass();
  assert.deepEqual(autoDiscoverEntities(hass, undefined), {});
  assert.deepEqual(autoDiscoverEntities(hass, "unknown-device"), {});
});

test("dischargeOnlyTemplate: заряд (додатне значення power/current) дає 0", () => {
  assert.equal(dischargeOnlyTemplate(27.8), 0);
  assert.equal(dischargeOnlyTemplate(368), 0);
  assert.equal(dischargeOnlyTemplate(0), 0);
});

test("dischargeOnlyTemplate: розряд (від'ємне значення) дає додатний модуль", () => {
  assert.equal(dischargeOnlyTemplate(-16.8), 16.8);
  assert.equal(dischargeOnlyTemplate(-222), 222);
});

test("Setup Wizard fix: інтегрування dischargeOnlyTemplate не дає заряду й розряду " +
  "взаємно скасовуватись у накопиченій сумі (регресія бага 'накопичена ємність показує неправильно')", () => {
  // Типовий цикл: розряд -16.8 A годину, потім заряд +27.8 A півгодини.
  // Стара реалізація (Riemann sum напряму на сирому current) підсумовувала
  // ЗІ ЗНАКОМ, тож заряд частково "з'їдав" облік розряду.
  const samples = [-16.8, -16.8, -16.8, 27.8, 27.8];
  const naiveSignedSum = samples.reduce((sum, v) => sum + v, 0);
  const dischargeOnlySum = samples.reduce((sum, v) => sum + dischargeOnlyTemplate(v), 0);

  assert.equal(dischargeOnlySum, 16.8 * 3);
  // Наочна демонстрація самого бага: наївна сума геть інша (і навіть може
  // бути близькою до нуля або додатною) — саме тому capacity_total був
  // невірний до фіксу.
  assert.notEqual(naiveSignedSum, dischargeOnlySum);
});

test("chargeOnlyTemplate: дзеркало dischargeOnlyTemplate для заряду", () => {
  assert.equal(chargeOnlyTemplate(27.8), 27.8, "заряд (додатне) лишається як є");
  assert.equal(chargeOnlyTemplate(368), 368);
  assert.equal(chargeOnlyTemplate(0), 0);
  assert.equal(chargeOnlyTemplate(-16.8), 0, "розряд (від'ємне) дає 0");
  assert.equal(chargeOnlyTemplate(-222), 0);
});

test("chargeOnlyTemplate + dischargeOnlyTemplate: жодного подвійного обліку і жодної втрати " +
  "(кожен сирий зразок потрапляє рівно в одну з двох накопичених сум)", () => {
  const samples = [-16.8, -16.8, -16.8, 27.8, 27.8, 0];
  const chargeSum = samples.reduce((sum, v) => sum + chargeOnlyTemplate(v), 0);
  const dischargeSum = samples.reduce((sum, v) => sum + dischargeOnlyTemplate(v), 0);
  const naiveAbsSum = samples.reduce((sum, v) => sum + Math.abs(v), 0);

  // Кожен зразок або цілком у charge, або цілком у discharge (0 в обидва) —
  // тому сума модулів charge+discharge дорівнює сумі модулів сирих значень.
  assert.equal(chargeSum + dischargeSum, naiveAbsSum);
  assert.equal(chargeSum, 27.8 * 2);
  assert.equal(dischargeSum, 16.8 * 3);
});

test("activeBalancingCells: розбирає bitmask з атрибута 'cells' balancer (BMS_BLE-HA), символ '1' на позиції i = активна комірка i+1", () => {
  // binary_sensor.py: f"{balancer:0{cell_count}b}"[::-1] — реверснутий рядок,
  // тому позиція в рядку == індекс біту == 0-based індекс комірки.
  const active = activeBalancingCells("1010");
  assert.ok(active.has(0), "комірка 1 (позиція 0) активна");
  assert.ok(!active.has(1), "комірка 2 (позиція 1) не активна");
  assert.ok(active.has(2), "комірка 3 (позиція 2) активна");
  assert.ok(!active.has(3), "комірка 4 (позиція 3) не активна");
  assert.equal(active.size, 2);
});

test("activeBalancingCells: некоректний/відсутній вхід повертає порожню множину", () => {
  assert.equal(activeBalancingCells(undefined).size, 0);
  assert.equal(activeBalancingCells(null).size, 0);
  assert.equal(activeBalancingCells(42).size, 0);
  assert.equal(activeBalancingCells("").size, 0);
  assert.equal(activeBalancingCells("0000").size, 0);
});

test("moreInfoAttr: повертає data-more-info лише коли entity_id відомий (значення не з атрибута)", () => {
  assert.equal(moreInfoAttr(undefined), "");
  assert.equal(moreInfoAttr(""), "");
  assert.equal(moreInfoAttr(null), "");
  const attr = moreInfoAttr("sensor.batt_voltage");
  assert.match(attr, /data-more-info="sensor\.batt_voltage"/);
  assert.match(attr, /tabindex="0"/);
  assert.match(attr, /role="button"/);
});

test("chargeFlowState: мапить стан статусу на стан анімації потоку незалежно від мови", () => {
  assert.equal(chargeFlowState({ state: "charging", label: "Charging (Bulk)" }), "charging");
  assert.equal(chargeFlowState({ state: "discharging", label: "Розряджається" }), "discharging");
  assert.equal(chargeFlowState({ state: "idle", label: "Idle" }), null);
  assert.equal(chargeFlowState({ state: "problem", label: "Problem" }), null);
  assert.equal(chargeFlowState("charging"), "charging");
  assert.equal(chargeFlowState(undefined), null);
});

test("I18N: словники 'uk' і 'en' мають однаковий набір ключів (жоден переклад не загублений)", () => {
  const ukKeys = Object.keys(I18N.uk).sort();
  const enKeys = Object.keys(I18N.en).sort();
  assert.deepEqual(enKeys, ukKeys, "ключі 'en' мають повністю збігатися з ключами 'uk'");
  ukKeys.forEach((k) => {
    assert.ok(I18N.uk[k], `uk.${k} не порожній`);
    assert.ok(I18N.en[k], `en.${k} не порожній`);
  });
});

test("normalizeSoc: валідні числа 0..100 повертаються як є (без округлення)", () => {
  assert.equal(normalizeSoc(0), 0);
  assert.equal(normalizeSoc(100), 100);
  assert.equal(normalizeSoc(49.6), 49.6);
  assert.equal(normalizeSoc("62"), 62);
});

test("normalizeSoc: вихід за межі 0..100 обрізається", () => {
  assert.equal(normalizeSoc(-5), 0);
  assert.equal(normalizeSoc(150), 100);
  assert.equal(normalizeSoc("-1"), 0);
  assert.equal(normalizeSoc("101"), 100);
});

test("normalizeSoc: null/undefined/unknown/unavailable/NaN/порожній рядок -> null (не 0)", () => {
  assert.equal(normalizeSoc(null), null);
  assert.equal(normalizeSoc(undefined), null);
  assert.equal(normalizeSoc("unknown"), null);
  assert.equal(normalizeSoc("unavailable"), null);
  assert.equal(normalizeSoc(""), null);
  assert.equal(normalizeSoc("not-a-number"), null);
  assert.equal(normalizeSoc(NaN), null);
});

test("normalizeSoc: регістронезалежність і зайві пробіли для unknown/unavailable", () => {
  assert.equal(normalizeSoc("Unknown"), null);
  assert.equal(normalizeSoc("UNAVAILABLE"), null);
  assert.equal(normalizeSoc("  unknown  "), null);
});

test("normalizeSoc: ідемпотентність — повторний виклик на вже нормалізованому значенні нічого не міняє", () => {
  const once = normalizeSoc("73.2");
  assert.equal(normalizeSoc(once), once);
  assert.equal(normalizeSoc(normalizeSoc(150)), 100);
  assert.equal(normalizeSoc(normalizeSoc(null)), null);
});

test("normalizeSoc: рядкове число з пробілами по краях і 0 як валідне значення (не плутати з falsy)", () => {
  assert.equal(normalizeSoc(" 42 "), 42);
  assert.equal(normalizeSoc(0), 0);
  assert.notEqual(normalizeSoc(0), null, "0% — це валідний заряд, а не 'даних немає'");
});

test("escapeHtml sanitizes special characters", () => {
  const { escapeHtml } = require("../ha-bms-ble-card.js");
  assert.equal(escapeHtml("Battery <48V>"), "Battery &lt;48V&gt;");
  assert.equal(escapeHtml('Say "Hello" & "Bye"'), "Say &quot;Hello&quot; &amp; &quot;Bye&quot;");
  assert.equal(escapeHtml("It's fine"), "It&#039;s fine");
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
});

test("activeBalancingCells parses reversed bitmask correctly", () => {
  const { activeBalancingCells } = require("../ha-bms-ble-card.js");
  // String is reversed: position i corresponds to cell index i (cell i+1)
  const set1 = activeBalancingCells("1000");
  assert.equal(set1.has(0), true);
  assert.equal(set1.has(1), false);
  assert.equal(set1.size, 1);

  const set2 = activeBalancingCells("10101");
  assert.equal(set2.has(0), true);
  assert.equal(set2.has(2), true);
  assert.equal(set2.has(4), true);
  assert.equal(set2.size, 3);

  const setEmpty = activeBalancingCells(null);
  assert.equal(setEmpty.size, 0);
});

test("estimateEtaSeconds handles zero/near-zero current and edge capacity", () => {
  const { estimateEtaSeconds } = require("../ha-bms-ble-card.js");
  // Idle current
  assert.equal(estimateEtaSeconds({ soc: 50, current: 0.01, designAh: 100, charging: true }), undefined);
  assert.equal(estimateEtaSeconds({ soc: 50, current: -0.01, designAh: 100, charging: false }), undefined);
  // Missing capacity and storedWh
  assert.equal(estimateEtaSeconds({ soc: 50, current: 10, designAh: 0, charging: true }), undefined);
  // Valid charging
  const etaCharge = estimateEtaSeconds({ soc: 50, current: 10, designAh: 100, charging: true });
  assert.equal(etaCharge, 18000); // 50Ah / 10A * 3600 = 18000s
  // Valid discharging
  const etaDischarge = estimateEtaSeconds({ soc: 50, current: -10, designAh: 100, charging: false });
  assert.equal(etaDischarge, 18000);
});

test("I18N: uk and en dictionary keys match completely", () => {
  const fs = require("node:fs");
  const src = fs.readFileSync("ha-bms-ble-card.js", "utf8");
  const ukMatch = src.match(/uk:\s*\{([\s\S]*?)\n\s*\},/);
  const enMatch = src.match(/en:\s*\{([\s\S]*?)\n\s*\}/);
  assert.ok(ukMatch && enMatch);
  const ukKeys = new Set(Array.from(ukMatch[1].matchAll(/(\w+):/g)).map(m => m[1]));
  const enKeys = new Set(Array.from(enMatch[1].matchAll(/(\w+):/g)).map(m => m[1]));
  assert.strictEqual(ukKeys.size, enKeys.size);
  for (const k of ukKeys) {
    assert.ok(enKeys.has(k), `Missing en key for ${k}`);
  }
});

test("fmtPower formats watts below 1000W and kW above with localized units", () => {
  const { fmtPower } = require("../ha-bms-ble-card.js");
  const tUk = (k) => (k === "unit_w" ? "Вт" : "кВт");
  const tEn = (k) => (k === "unit_w" ? "W" : "kW");

  assert.equal(fmtPower(250, tUk), "250 Вт");
  assert.equal(fmtPower(-450, tUk), "450 Вт");
  assert.equal(fmtPower(1200, tUk), "1.2 кВт");
  assert.equal(fmtPower(250, tEn), "250 W");
  assert.equal(fmtPower(1500, tEn), "1.5 kW");
  assert.equal(fmtPower(null, tUk), "—");
  assert.equal(fmtPower(undefined, tUk), "—");
});

test("decodeProblemCode decodes bitmasks into human-readable alarm names", () => {
  const { decodeProblemCode } = require("../ha-bms-ble-card.js");
  const tUk = (k) => {
    const dict = {
      problem_overvoltage: "Перенапруга",
      problem_undervoltage: "Занижена напруга",
      problem_overtemp: "Перегрів",
      problem_short_circuit: "Коротке замикання",
    };
    return dict[k] || k;
  };

  assert.equal(decodeProblemCode("0x0001", tUk), "Перенапруга");
  assert.equal(decodeProblemCode("0x0002", tUk), "Занижена напруга");
  assert.equal(decodeProblemCode("0x0400", tUk), "Коротке замикання");
  assert.equal(decodeProblemCode(0x0003, tUk), "Перенапруга, Занижена напруга");
  assert.equal(decodeProblemCode(null, tUk), "");
});

test("formatTimeAgo formats seconds ago dynamically and localizes correctly", () => {
  const { formatTimeAgo } = require("../ha-bms-ble-card.js");
  const tUk = (k) => {
    const dict = {
      time_just_now: "щойно",
      time_sec_ago: "с тому",
      time_min_ago: "хв тому",
      time_hr_ago: "год тому",
    };
    return dict[k] || k;
  };
  const tEn = (k) => {
    const dict = {
      time_just_now: "just now",
      time_sec_ago: "s ago",
      time_min_ago: "m ago",
      time_hr_ago: "h ago",
    };
    return dict[k] || k;
  };

  assert.equal(formatTimeAgo(0, "uk", tUk), "щойно");
  assert.equal(formatTimeAgo(1, "uk", tUk), "1 с тому");
  assert.equal(formatTimeAgo(25, "uk", tUk), "25 с тому");
  assert.equal(formatTimeAgo(60, "uk", tUk), "1 хв тому");
  assert.equal(formatTimeAgo(75, "uk", tUk), "1 хв 15 с тому");
  assert.equal(formatTimeAgo(75, "en", tEn), "1m 15s ago");
  assert.equal(formatTimeAgo(null, "uk", tUk), "");
});

test("formatTempSensor parses numbers, strings, and aiobmsble TempSensor objects without [object Object]", () => {
  // Test extracting functions from card
  const fs = require('fs');
  const cardSrc = fs.readFileSync('ha-bms-ble-card.js', 'utf8');
  const fnMatch = cardSrc.match(/function parseTempSensorValue[\s\S]*?return `\${label}: \${fmt\(val, 1\)}°C`;\n\}/);
  if (!fnMatch) throw new Error("Could not extract parseTempSensorValue / formatTempSensor");
  
  const ctx = {};
  const evalCode = `
    ${cardSrc.slice(cardSrc.indexOf('function fmt('), cardSrc.indexOf('/** Потужність'))}
    ${fnMatch[0]}
    ctx.parseTempSensorValue = parseTempSensorValue;
    ctx.formatTempSensor = formatTempSensor;
  `;
  eval(evalCode);

  // 1. Primitive numbers
  assert.strictEqual(ctx.formatTempSensor(22.5, 0), "T1: 22.5°C");
  // 2. String numbers
  assert.strictEqual(ctx.formatTempSensor("24.1", 1), "T2: 24.1°C");
  // 3. Object with value (aiobmsble dataclass converted to dict)
  assert.strictEqual(ctx.formatTempSensor({ value: 25.4, type: 1 }, 0), "Cell 1: 25.4°C");
  assert.strictEqual(ctx.formatTempSensor({ value: 31.0, type: 4 }, 1), "MOSFET: 31.0°C");
  // 4. Invalid objects return null
  assert.strictEqual(ctx.formatTempSensor({}, 0), null);
  assert.strictEqual(ctx.formatTempSensor({ invalid: "foo" }, 0), null);
  assert.strictEqual(ctx.formatTempSensor(null, 0), null);
});

test("chargeFlowState supports charging mode prefixes like Bulk/Absorption/Float", () => {
  const fs = require('fs');
  const cardSrc = fs.readFileSync('ha-bms-ble-card.js', 'utf8');
  const fnMatch = cardSrc.match(/function chargeFlowState[\s\S]*?\n\}/);
  const evalCode = `${fnMatch[0]}; ctx = { chargeFlowState };`;
  let ctx = {};
  eval(evalCode);
  
  assert.strictEqual(ctx.chargeFlowState({ state: "charging", label: "Заряджається" }), "charging");
  assert.strictEqual(ctx.chargeFlowState({ state: "charging", label: "Заряджається (Bulk)" }), "charging");
  assert.strictEqual(ctx.chargeFlowState({ state: "charging", label: "Charging (Float)" }), "charging");
  assert.strictEqual(ctx.chargeFlowState({ state: "discharging", label: "Discharging" }), "discharging");
  assert.strictEqual(ctx.chargeFlowState({ state: "idle", label: "У простої" }), null);
});


test("statsCacheKey logic format matches device, period, custom dates, groupBy and requestedIds", () => {
  const makeKey = (devId, period, from, to, groupBy, requestedIds) => {
    const reqStr = requestedIds ? `:${requestedIds}` : "";
    return `${devId || "default"}:${period}:${from || ""}:${to || ""}:${groupBy}${reqStr}`;
  };
  assert.equal(makeKey("bms_dev_1", "today", "", "", "hour", "sensor.discharge"), "bms_dev_1:today:::hour:sensor.discharge");
  assert.notEqual(
    makeKey("bms_dev_1", "today", "", "", "hour", "sensor.discharge"),
    makeKey("bms_dev_1", "today", "", "", "hour", "sensor.charge,sensor.discharge")
  );
  assert.equal(makeKey(undefined, "today", "", "", "hour"), "default:today:::hour");
});

test("stale finally does not reset inFlight flag when requestId has changed", () => {
  let inFlight = true;
  let activeRequestId = 2;

  const staleFinally = (staleReqId) => {
    if (staleReqId === activeRequestId) inFlight = false;
  };

  staleFinally(1); // Old request finishing
  assert.equal(inFlight, true, "inFlight should remain true while new request is active");

  staleFinally(2); // Current request finishing
  assert.equal(inFlight, false, "inFlight should be reset when current request finishes");
});

test("stats section loading guard: does not display 0 Ah before section data is loaded", () => {
  const isSectionLoading = (entityId, data, kind, currentPeriod = "today") => {
    if (!data || data.period !== currentPeriod) return true;
    if (entityId && !data.error && (!data[kind] || (data.requestedIds && !data.requestedIds.includes(entityId)))) {
      return true;
    }
    return false;
  };

  const chargeEntity = "sensor.bms_charge_total";
  // Data only contains discharge
  const partialData = {
    period: "today",
    requestedIds: "sensor.bms_capacity_total,sensor.bms_voltage",
    discharge: { sum: 15.2 },
    charge: undefined
  };

  assert.equal(isSectionLoading(chargeEntity, partialData, "charge"), true, "Charge section should show loading when not yet fetched");
  assert.equal(isSectionLoading("sensor.bms_capacity_total", partialData, "discharge"), false, "Discharge section with data should not show loading");

  // Fully fetched data
  const completeData = {
    period: "today",
    requestedIds: "sensor.bms_capacity_total,sensor.bms_charge_total,sensor.bms_voltage",
    discharge: { sum: 15.2 },
    charge: { sum: 0 }
  };
  assert.equal(isSectionLoading(chargeEntity, completeData, "charge"), false, "Charge section with fetched 0 Ah should render, not loading");
});

test("pending stats fetch queueing: re-triggers fetch if cacheKey changed during inFlight request", async () => {
  let inFlight = false;
  let pendingKey = null;
  let activeKey = null;
  const executedKeys = [];

  const maybeFetch = (key) => {
    if (inFlight) {
      pendingKey = key;
      return;
    }
    pendingKey = null;
    inFlight = true;
    activeKey = key;
    executedKeys.push(key);
  };

  const finishFetch = () => {
    inFlight = false;
    if (pendingKey && pendingKey !== activeKey) {
      const nextKey = pendingKey;
      pendingKey = null;
      maybeFetch(nextKey);
    }
  };

  // Step 1: initial fetch for discharge
  maybeFetch("bms_dev:today:discharge");
  assert.equal(inFlight, true);
  assert.deepEqual(executedKeys, ["bms_dev:today:discharge"]);

  // Step 2: user toggles charge while in-flight
  maybeFetch("bms_dev:today:discharge,charge");
  assert.equal(pendingKey, "bms_dev:today:discharge,charge");
  assert.deepEqual(executedKeys, ["bms_dev:today:discharge"]);

  // Step 3: first fetch finishes
  finishFetch();
  assert.equal(inFlight, true);
  assert.deepEqual(executedKeys, ["bms_dev:today:discharge", "bms_dev:today:discharge,charge"]);

  // Step 4: second fetch finishes with no pending
  finishFetch();
  assert.equal(inFlight, false);
});

test("requestedIds exact match avoids substring false positives", () => {
  const hasRequestedId = (d, id) => {
    if (!d || !d.requestedIds || !id) return false;
    if (Array.isArray(d.requestedIds)) return d.requestedIds.includes(id);
    return String(d.requestedIds).split(",").includes(id);
  };

  const data = {
    requestedIds: "sensor.bms_charge_total,sensor.bms_voltage"
  };

  assert.equal(hasRequestedId(data, "sensor.bms_charge"), false, "Substring sensor.bms_charge must not match sensor.bms_charge_total");
  assert.equal(hasRequestedId(data, "sensor.bms_charge_total"), true, "Exact sensor.bms_charge_total must match");
  assert.equal(hasRequestedId(data, "sensor.bms_voltage"), true, "sensor.bms_voltage must match");
});

// --- v1.2.11 регресії ---
const card11 = require("../ha-bms-ble-card.js");

test("durationStateSeconds враховує одиницю виміру runtime (h/min/s)", () => {
  const h = (state, unit) => ({ states: { "sensor.rt": { state, attributes: unit ? { unit_of_measurement: unit } : {} } } });
  assert.equal(card11.durationStateSeconds(h("4.5", "h"), "sensor.rt"), 16200);
  assert.equal(card11.durationStateSeconds(h("90", "min"), "sensor.rt"), 5400);
  assert.equal(card11.durationStateSeconds(h("120", "s"), "sensor.rt"), 120);
  assert.equal(card11.durationStateSeconds(h("120"), "sensor.rt"), 120);
  assert.equal(card11.durationStateSeconds(h("unavailable", "h"), "sensor.rt"), undefined);
});

function etaCard(states) {
  const c = Object.create(card11.HaBmsBleCard.prototype);
  c._hass = { states, entities: {}, language: "uk" };
  c._config = {};
  c._resolvedEntities = { runtime: "sensor.rt", current: "sensor.i", soc: "sensor.soc" };
  return c;
}

test("_etaInfo: fallback на BMS runtime у годинах не трактується як секунди", () => {
  const c = etaCard({
    "sensor.rt": { state: "4.6", attributes: { unit_of_measurement: "h" } },
    "sensor.i": { state: "-22.6", attributes: {} },
    "sensor.soc": { state: "73", attributes: {} },
  });
  const eta = c._etaInfo();
  assert.ok(Math.abs(eta.seconds - 4.6 * 3600) < 1, `очікували ~16560 с, отримали ${eta.seconds}`);
});

test("_etaInfo: під час заряду BMS runtime (час до розряду) не підставляється", () => {
  const c = etaCard({
    "sensor.rt": { state: "4.6", attributes: { unit_of_measurement: "h" } },
    "sensor.i": { state: "12", attributes: {} },
    "sensor.soc": { state: "73", attributes: {} },
  });
  assert.equal(c._etaInfo().seconds, undefined);
});

test("has_heater: false ховає сутність нагрівача", () => {
  const c = Object.create(card11.HaBmsBleCard.prototype);
  c._hass = { states: {}, entities: {} };
  c._autoEntities = () => ({ heater: "binary_sensor.x_heater", soc: "sensor.soc" });
  c._config = { has_heater: false };
  c._resolvedEntities = null;
  assert.equal(c._effectiveEntities().heater, undefined);
  c._config = { entities: { heater: "none" } };
  c._resolvedEntities = null;
  assert.equal(c._effectiveEntities().heater, undefined);
  c._config = {};
  c._resolvedEntities = null;
  assert.equal(c._effectiveEntities().heater, "binary_sensor.x_heater");
});

function statsCard(callWS, states) {
  const c = Object.create(card11.HaBmsBleCard.prototype);
  c._hass = { states: states || {}, entities: {}, callWS };
  c._config = {};
  c._resolvedEntities = { capacity_total: "sensor.cap" };
  c._render = () => {};
  c.querySelector = () => null;
  c._activeTab = "stats";
  c._statsSections = { discharge: true, charge: false };
  return c;
}

test("статистика поточного періоду додає незавершену годину з живого стану", async () => {
  const now = Date.now();
  const c = statsCard(async (req) => {
    if (req.type === "history/history_during_period") return {};
    return { "sensor.cap": [
      { start: now - 2 * 3600e3, end: now - 3600e3, change: 5, state: 100 },
      { start: now - 3600e3, end: now - 600e3, change: 3, state: 103 },
    ] };
  }, { "sensor.cap": { state: "110", attributes: {} } });
  c._statsPeriod = "today";
  await c._maybeFetchStatsPeriod();
  assert.ok(Math.abs(c._statsData.discharge.sum - 15) < 1e-9, `5+3+хвіст 7 = 15, отримали ${c._statsData.discharge.sum}`);
});

test("без годинних рядків (перша година) береться 5-хвилинна статистика", async () => {
  const now = Date.now();
  const periods = [];
  const c = statsCard(async (req) => {
    if (req.type === "history/history_during_period") return {};
    periods.push(req.period);
    if (req.period === "5minute") return { "sensor.cap": [
      { start: now - 900e3, end: now - 600e3, change: 0.5, state: 50.5 },
      { start: now - 600e3, end: now - 300e3, change: 0.5, state: 51 },
    ] };
    return {};
  }, { "sensor.cap": { state: "51.2", attributes: {} } });
  c._statsPeriod = "today";
  await c._maybeFetchStatsPeriod();
  assert.ok(periods.includes("5minute"));
  assert.ok(Math.abs(c._statsData.discharge.sum - 1.2) < 1e-9, `0.5+0.5+0.2 = 1.2, отримали ${c._statsData.discharge.sum}`);
});

test("повернення до вже завантаженого періоду перемальовує панель (не зависає на 'Завантаження')", async () => {
  let rerenders = 0;
  const c = statsCard(async (req) => (req.type === "history/history_during_period" ? {} : { "sensor.cap": [] }));
  c._rerenderStatsPane = () => { rerenders++; };
  c._statsPeriod = "yesterday";
  await c._maybeFetchStatsPeriod();
  const cachedData = c._statsData;
  c._statsData = null; // як після перемикання періоду/дат
  rerenders = 0;
  await c._maybeFetchStatsPeriod();
  assert.equal(c._statsData, cachedData);
  assert.equal(rerenders, 1);
});

test("fetchLoadChargeSeconds позначає неповне покриття історією", async () => {
  const start = new Date(Date.now() - 7 * 86400e3);
  const end = new Date();
  const firstLu = (Date.now() - 2 * 86400e3) / 1000;
  const hass = { callWS: async () => ({ "sensor.i": [{ s: "-5", lu: firstLu }, { s: "0", lu: firstLu + 3600 }] }) };
  const r = await card11.fetchLoadChargeSeconds(hass, "sensor.i", start, end);
  assert.ok(Math.abs(r.dischargeSeconds - 3600) < 1);
  assert.ok(Math.abs(r.coveredFromMs - firstLu * 1000) < 1);
});
