const assert = require("assert");
const path = require("path");

// Mock environment for DOM testing
class MockElement {
  constructor(tagName = "div") {
    this.tagName = tagName;
    this.children = [];
    this._listeners = {};
    this.dataset = {};
    this.style = {};
    this.attributes = {};
    this.innerHTML = "";
    this.textContent = "";
    const classes = new Set();
    this.classList = {
      toggle: (c, force) => {
        const shouldHave = force === undefined ? !classes.has(c) : !!force;
        if (shouldHave) classes.add(c); else classes.delete(c);
        return shouldHave;
      },
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    };
  }
  addEventListener(event, handler) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(handler);
  }
  removeEventListener(event, handler) {
    if (!this._listeners[event]) return;
    this._listeners[event] = this._listeners[event].filter(h => h !== handler);
  }
  dispatchEvent(event) {
    const list = this._listeners[event.type || event] || [];
    list.forEach(fn => fn(event));
    return true;
  }
  setAttribute(k, v) { this.attributes[k] = String(v); }
  getAttribute(k) { return this.attributes[k] || null; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) {
    this.children = this.children.filter(c => c !== child);
    return child;
  }
  querySelector(sel) {
    return this._mockQuery(sel);
  }
  querySelectorAll(sel) {
    const res = this._mockQueryAll(sel);
    return res;
  }
  _mockQuery(sel) {
    // Basic selector match
    if (sel.startsWith(".")) {
      const cls = sel.slice(1).split("[")[0].split(" ")[0];
      if (this.className && this.className.includes(cls)) return this;
    }
    for (const c of this.children) {
      if (c._mockQuery) {
        const found = c._mockQuery(sel);
        if (found) return found;
      }
    }
    return new MockElement();
  }
  _mockQueryAll(sel) {
    const results = [];
    if (sel.startsWith(".")) {
      const cls = sel.slice(1).split("[")[0].split(" ")[0];
      if (this.className && this.className.includes(cls)) results.push(this);
    }
    for (const c of this.children) {
      if (c._mockQueryAll) {
        results.push(...c._mockQueryAll(sel));
      }
    }
    return results;
  }
}

global.HTMLElement = MockElement;
global.customElements = { define() {}, get() {} };
global.window = global;
global.document = {
  createElement: (tag) => new MockElement(tag)
};
global.console = console;

const cardPath = path.join(__dirname, "..", "ha-bms-ble-card.js");
const mod = require(cardPath);

console.log("Running comprehensive DOM & runtime verification tests...");

// --- 1. Verify No Template String Literals in I18N Dictionaries ---
{
  for (const lang of ["uk", "en"]) {
    const dict = mod.I18N[lang];
    for (const [key, val] of Object.entries(dict)) {
      assert.ok(typeof val === "string", `${lang}.${key} must be a string`);
      assert.ok(!val.includes("${"), `${lang}.${key} contains unresolved template expression '\${': ${val}`);
    }
  }
  assert.ok(mod.I18N.uk.error_no_bms_device.includes("BMS_BLE-HA"), "uk.error_no_bms_device has correct message");
  assert.ok(mod.I18N.en.error_no_bms_device.includes("BMS_BLE-HA"), "en.error_no_bms_device has correct message");
  console.log("  ✓ No unresolved template strings in I18N dictionaries");
}

// --- 2. I18N Key Parity Check ---
{
  const ukKeys = Object.keys(mod.I18N.uk).sort();
  const enKeys = Object.keys(mod.I18N.en).sort();
  assert.deepStrictEqual(ukKeys, enKeys, "Усі ключі uk та en словників повністю збігаються");
  console.log("  ✓ I18N dictionary parity passed (100% keys match)");
}

// --- 3. Verify Manual 30-Day Stats Button & Click Lifecycle ---
{
  const card = Object.create(mod.HaBmsBleCard.prototype);
  card._uid = "test-uid";
  card._lang = "uk";
  card._t = (k) => mod.I18N.uk[k] || k;
  card._e = (k) => (k === "current" ? "sensor.current" : null);
  card._statsPeriod = "today";
  card._statsSections = { discharge: true, charge: false };
  card._statsData = { period: "today", discharge: { sum: 10 } };
  card._statsAllTimeDuration = undefined;
  card._statsAllTimeDurationInFlight = false;

  const html = card._renderStatsPeriodSection("discharge");
  assert.ok(html.includes("bms-btn-calc-30d"), "Кнопка .bms-btn-calc-30d має бути в розмірці");
  assert.ok(html.includes(mod.I18N.uk.stats_calc_30d), "Кнопка має текст 'Розрахувати за 30 днів'");

  // Test click triggers fetch
  let fetchTriggered = false;
  card._maybeFetchStatsAllTimeDuration = (force) => {
    if (force) fetchTriggered = true;
  };

  const btn = new MockElement("button");
  btn.className = "bms-btn-calc-30d";
  card.querySelectorAll = (sel) => {
    if (sel.includes(".bms-btn-calc-30d")) return [btn];
    return [];
  };

  card._wireStatsPaneEvents();
  assert.strictEqual(btn._listeners["click"]?.length, 1, "Клік обробник прив'язаний до кнопки");
  btn.dispatchEvent({ type: "click", stopPropagation() {}, preventDefault() {} });
  assert.strictEqual(fetchTriggered, true, "Клік викликає _maybeFetchStatsAllTimeDuration(true)");

  // In-flight state
  card._statsAllTimeDurationInFlight = true;
  const inFlightHtml = card._renderStatsPeriodSection("discharge");
  assert.ok(inFlightHtml.includes("disabled"), "Під час запиту кнопка має бути disabled");
  assert.ok(inFlightHtml.includes(mod.I18N.uk.stats_calculating), "Під час запиту кнопка показує 'Розрахунок...'");

  // Error state
  card._statsAllTimeDurationInFlight = false;
  card._statsAllTimeDurationError = true;
  const errorHtml = card._renderStatsPeriodSection("discharge");
  assert.ok(errorHtml.includes(mod.I18N.uk.stats_calc_error), "Помилка розрахунку відображається користувачеві");

  console.log("  ✓ Manual 30-day stats button lifecycle & event dispatch passed");
}

// --- 4. Runtime Execution: _updateDynamicDom() must NOT throw ---
{
  const card = Object.create(mod.HaBmsBleCard.prototype);
  card._uid = "test-uid";
  card._lang = "uk";
  card._config = { display_mode: "inline" };
  card._t = (k) => mod.I18N.uk[k] || k;
  card._e = (k) => `sensor.${k}`;
  card._batteryName = () => "Test BMS";
  card._statusInfo = () => ({ state: "discharging", label: "Розряджання", icon: "ti-battery", color: "warning" });
  card._statusColorVars = () => ({ bg: "#fff", fg: "#000" });
  card._balancingActive = () => false;
  card._etaInfo = () => ({ seconds: 3600 });
  card._storedEnergyWh = () => 2500;
  card._cellsStats = () => ({ min: 3.25, max: 3.35, delta: 0.1, minIdx: 0, maxIdx: 3, cells: [3.25, 3.30, 3.32, 3.35] });
  card._activeTab = "home";
  card._hass = {
    states: {
      "sensor.soc": { state: "50", attributes: {} },
      "sensor.voltage": { state: "13.2", attributes: {} },
      "sensor.current": { state: "-10.0", attributes: {} },
      "sensor.power": { state: "-132", attributes: {} },
      "sensor.temperature": { state: "25.0", attributes: {} },
      "sensor.soh": { state: "99", attributes: {} },
      "sensor.charge_cycles": { state: "42", attributes: {} },
      "sensor.design_capacity": { state: "100", attributes: {} },
      "sensor.cycle_capacity": { state: "2500", attributes: {} },
      "sensor.delta_cell_voltage": { state: "0.1", attributes: { cell_voltages: [3.25, 3.30, 3.32, 3.35] } },
    }
  };

  // Mock DOM tree queries for full view (must NOT match .bms-mini to test full-card branch)
  const fullEl = () => {
    const el = new MockElement();
    el.remove = () => {};
    el.querySelector = () => fullEl();
    el.querySelectorAll = () => [fullEl(), fullEl(), fullEl()];
    el.appendChild = (c) => c;
    return el;
  };
  card.querySelector = (sel) => {
    if (sel === ".bms-mini") return null;
    const el = fullEl();
    el.className = sel.replace(".", "");
    return el;
  };
  card.querySelectorAll = (sel) => {
    return [fullEl(), fullEl(), fullEl()];
  };

  // Verify runtime execution in full mode (tests design_capacity and capacity update without ReferenceError)
  assert.doesNotThrow(() => {
    card._updateDynamicDom();
  }, "card._updateDynamicDom() runs without throwing in full mode");

  // Verify runtime execution in widget mode
  card._config.display_mode = "widget";
  assert.doesNotThrow(() => {
    card._updateDynamicDom();
  }, "card._updateDynamicDom() runs without throwing in widget mode");

  console.log("  ✓ Runtime execution of _updateDynamicDom() verified without errors");
}

// --- 5. Verify Fast Patch in Widget Mini View Structure ---
{
  const card = Object.create(mod.HaBmsBleCard.prototype);
  card._uid = "test-uid";
  card._lang = "en";
  card._t = (k) => mod.I18N.en[k] || k;
  card._e = (k) => `sensor.${k}`;
  card._batteryName = () => "Test BMS";
  card._statusInfo = () => ({ state: "idle", label: "Idle", icon: "ti-battery", color: "neutral" });
  card._hass = {
    states: {
      "sensor.soc": { state: "85", attributes: {} },
      "sensor.voltage": { state: "13.32", attributes: {} },
      "sensor.current": { state: "0.0", attributes: {} },
      "sensor.power": { state: "0", attributes: {} },
      "sensor.temperature": { state: "22.5", attributes: {} },
    }
  };

  const miniHtml = card._renderMiniView();
  assert.ok(miniHtml.includes('class="bms-mini"'), "Рендериться контейнер .bms-mini");
  assert.ok(miniHtml.includes('data-metric-key="voltage"'), "voltage має data-metric-key");
  assert.ok(miniHtml.includes('data-metric-key="current"'), "current має data-metric-key");
  assert.ok(miniHtml.includes('data-metric-key="power"'), "power має data-metric-key");
  assert.ok(miniHtml.includes('data-metric-key="temperature"'), "temperature має data-metric-key");

  // Zero Cyrillic in English mini view
  const cyrillicRegex = /[а-яіїєґА-ЯІЇЄҐ]/;
  assert.ok(!cyrillicRegex.test(miniHtml), "Mini view в English режимі не містить кирилиці");

  console.log("  ✓ Widget mini view structure and English localization passed");
}

console.log("ALL VERIFICATION CHECKS PASSED SUCCESSFULLY!");

// --- 6. Verify Visual Editor Appearance Tab & Scale Controls ---
{
  const editor = new mod.HaBmsBleCardEditor();
  editor._config = { battery_scale: 120, grid_scale: 90, load_scale: 110, flow_vertical_offset: 15 };
  editor._tab = "appearance";
  editor._t = (k) => mod.I18N.uk[k] || k;
  
  // Render appearance tab
  editor._render();
  const html = editor.innerHTML;
  assert.ok(html.includes('data-tab="appearance"'), "Вкладка appearance присутня у переліку вкладок");
  assert.ok(html.includes('id="battery_scale"'), "Інпут battery_scale присутній");
  assert.ok(html.includes('id="grid_scale"'), "Інпут grid_scale присутній");
  assert.ok(html.includes('id="load_scale"'), "Інпут load_scale присутній");
  assert.ok(html.includes('id="flow_vertical_offset"'), "Інпут flow_vertical_offset присутній");
  assert.ok(html.includes('data-scale-target="battery_scale"'), "Кнопки +/- для battery_scale присутні");
  assert.ok(html.includes('data-scale-target="flow_vertical_offset"'), "Кнопки +/- для flow_vertical_offset присутні");
  assert.ok(html.includes('120%'), "Відображається поточне значення battery_scale (120%)");
  assert.ok(html.includes('+15px'), "Відображається поточне значення flow_vertical_offset (+15px)");

  console.log("  ✓ Visual editor appearance tab & scale controls verified");
}

// --- 7. Verify Card Scaling & Smooth Flow State Attributes ---
{
  const card = Object.create(mod.HaBmsBleCard.prototype);
  card._uid = "test-uid";
  card._lang = "uk";
  card._config = { battery_scale: 115, grid_scale: 95, load_scale: 105, flow_vertical_offset: 20 };
  card._t = (k) => mod.I18N.uk[k] || k;
  card._e = (k) => (k === "charging" ? "binary_sensor.charging" : `sensor.${k}`);
  card._batteryName = () => "Test BMS";
  card._statusInfo = () => ({ state: "charging", label: "Заряджається", icon: "ti-battery", color: "success" });
  card._statusColorVars = () => ({ bg: "#fff", fg: "#000" });
  card._balancingActive = () => false;
  card._etaInfo = () => ({ seconds: 1200 });
  card._storedEnergyWh = () => 1500;
  card._cellStats = () => null;
  card._activeTab = "home";
  card._homeSections = { status: true, metrics: true, chips: true };
  card._hass = {
    states: {
      "binary_sensor.charging": { state: "on", attributes: {} },
      "sensor.soc": { state: "80", attributes: {} },
      "sensor.voltage": { state: "13.4", attributes: {} },
      "sensor.current": { state: "15.0", attributes: {} },
      "sensor.power": { state: "201", attributes: {} },
      "sensor.temperature": { state: "21.0", attributes: {} },
    }
  };

  card._hass.states["sensor.current"].attributes.heater_current = [2.5];
  const fullHtml = card._renderFullView();
  assert.ok(fullHtml.includes(mod.I18N.uk.lbl_heater_current), "Струм нагрівача відображається українською, коли атрибут доступний");
  assert.ok(fullHtml.includes("2.50 A"), "Атрибут heater_current відображається в амперах");
  card._lang = "en";
  card._t = (key) => mod.I18N.en[key] || key;
  const englishHtml = card._renderFullView();
  assert.ok(englishHtml.includes(mod.I18N.en.lbl_heater_current), "Струм нагрівача відображається англійською");
  assert.ok(englishHtml.includes("2.50 A"), "Значення струму збережене в англомовному вигляді");
  card._lang = "uk";
  card._t = (key) => mod.I18N.uk[key] || key;
  delete card._hass.states["sensor.current"].attributes.heater_current;
  const withoutHeaterCurrentHtml = card._renderFullView();
  assert.ok(!withoutHeaterCurrentHtml.includes(mod.I18N.uk.lbl_heater_current), "Струм нагрівача прихований, якщо атрибут відсутній");
  assert.ok(fullHtml.includes('class="flow-row"'), "flow-row присутній");
  assert.ok(fullHtml.includes('data-flow-state="charging"'), "data-flow-state встановлено в charging");
  assert.ok(fullHtml.includes('--bms-bat-scale: 1.15'), "CSS-змінна --bms-bat-scale встановлена коректно");
  assert.ok(fullHtml.includes('--bms-grid-scale: 0.95'), "CSS-змінна --bms-grid-scale встановлена коректно");
  assert.ok(fullHtml.includes('--bms-load-scale: 1.05'), "CSS-змінна --bms-load-scale встановлена коректно");
  assert.ok(fullHtml.includes('--bms-flow-y: 20px'), "CSS-змінна --bms-flow-y встановлена коректно (20px)");

  const styles = card._styles();
  assert.ok(styles.includes('transition: transform 0.6s cubic-bezier(0.4, 0, 0.2, 1)'), "Іконки мають плавну CSS-анімацію переходу");
  assert.ok(styles.includes('--bms-grid-flow-mult: 1.25'), "Мережа збільшується під час заряду");
  assert.ok(styles.includes('--bms-load-flow-mult: 1.25'), "Навантаження збільшується під час розряду");
  assert.ok(styles.includes('.flow-node.grid-node .node-icon {'), "Під час заряду масштабується тільки іконка мережі");
  assert.ok(styles.includes('.flow-node.load-node .node-icon {'), "Під час розряду масштабується тільки іконка навантаження");
  assert.ok(!styles.includes('.flow-node.grid-node {\n          transform:'), "Контейнер мережі разом із текстом не масштабується");
  assert.ok(!styles.includes('.flow-node.load-node {\n          transform:'), "Контейнер навантаження разом із текстом не масштабується");

  console.log("  ✓ Card responsive scale styles & smooth transitions verified");

  // Перевірка шарів (z-index) та поведінки демо-анімації
  assert.ok(styles.includes(".header {\n          position: relative;\n          z-index: 5;"), "Шапка має position: relative та z-index: 5");
  assert.ok(styles.includes(".flow-status-wrap { position: relative; z-index: 0; display: flex; flex-direction: column; margin-bottom: 14px; }"), "Увесь flow-блок ізольований на нижньому stacking layer");
  assert.ok(styles.includes(".flow-row {\n          position: relative;\n          z-index: 1;"), "flow-row має z-index: 1 усередині ізольованого блоку");
  assert.ok(styles.includes("position: relative; bottom: auto; z-index: 2; margin-top: 16px;"), "Панель вкладок у звичайному потоці й над flow-блоком без sticky-перекриття");
  assert.ok(styles.includes("flex: 1 1 calc(203px * var(--bms-bat-scale, 1))"), "Масштаб батареї враховується у її фактичній ширині розкладки");
  assert.ok(styles.includes("min-width: calc(70px * var(--bms-bat-scale, 1))"), "Мінімальна ширина батареї масштабується разом із нею");
  assert.ok(!styles.includes("transform: scale(var(--bms-bat-scale, 1))"), "Батарея не візуально зсувається transform відносно стрілок");
  assert.ok(styles.includes("max(0px, (var(--bms-bat-scale, 1) - 1) * 180px)"), "Збільшення батареї резервує вертикальний простір перед панеллю вкладок");
  assert.ok(styles.includes(".flow-battery {\n          position: relative;\n          z-index: 1;"), "Батарея має z-index: 1 (шаром нижче за шапку й статус)");
  assert.ok(styles.includes(".discharge-box {\n          position: relative;\n          z-index: 5;"), "Блок статусу має z-index: 5 (шаром вище за батарею)");

  console.log("  ✓ Stacking context & z-index layers verified");

}

// --- 8. Verify Visual Editor default tab rendering (when _tab is undefined) ---
{
  const editor = new mod.HaBmsBleCardEditor();
  editor._config = { display_mode: "widget" };
  editor._t = (k) => mod.I18N.uk[k] || k;
  editor._tab = undefined; // Default state before any tab clicked

  editor._render();
  assert.ok(editor.innerHTML.includes('id="name"'), "Дефолтна вкладка (Основне) рендериться навіть коли _tab не визначено");
  assert.ok(editor.innerHTML.includes('class="bms-tab active"'), "Активна кнопка вкладки присутня");

  console.log("  ✓ Visual editor default tab rendering verified");
}

// --- 9. Verify Visual Editor Language selector & Settings Cache Notice ---
{
  const editor = new mod.HaBmsBleCardEditor();
  editor._config = { display_mode: "widget" };
  editor._t = (k) => mod.I18N.en[k] || k;
  editor._tab = "main";

  editor._render();
  assert.ok(editor.innerHTML.includes('id="bms-editor-lang-picker-btn"'), "Кнопка вибору мови у дизайні картки присутня у візуальному редакторі");
  assert.ok(editor.innerHTML.includes('id="bms-editor-lang-modal"'), "Модальне вікно вибору мови присутнє у візуальному редакторі");
  assert.ok(editor.innerHTML.includes('🇬🇧'), "Опція англійської мови присутня");
  assert.ok(editor.innerHTML.includes('🇺🇦'), "Опція української мови присутня");
  assert.ok(editor.innerHTML.includes('data-editor-lang="en"'), "Атрибут вибору англійської мови присутній");
  assert.ok(editor.innerHTML.includes('data-editor-lang="uk"'), "Атрибут вибору української мови присутній");

  // Перевірка наявності попередження про кеш у налаштуваннях
  const card = Object.create(mod.HaBmsBleCard.prototype);
  card._config = {};
  card._t = (k) => mod.I18N.en[k] || k;
  card._tab = "settings";
  card._homeSections = { status: true, metrics: true, chips: true };
  const fullHtml = card._renderFullView();
  assert.ok(fullHtml.includes("data-home-section="), "Перемикачі секцій присутні в налаштуваннях");
  assert.ok(fullHtml.includes(mod.I18N.en.settings_home_sections_cache_notice), "Попередження про скидання локальних налаштувань присутнє");

  console.log("  ✓ Visual editor language selector & settings cache notice verified");
}

// --- 10. BMS_BLE-HA 3.x entities: probes, MOSFET, problems, limits, balancing ---
{
  const P = "r_test", D = "dev-bms";
  const rows = [
    ["binary_sensor", "charging", null, "battery_charging", "off", {}],
    ["binary_sensor", "balancer", "balancer", null, "on", { balancing_cells: "0100" }],
    ["binary_sensor", "problem", null, "problem", "on", { problem_code: "0x2" }],
    ["binary_sensor", "charge_mosfet", "charge_mosfet", "power", "off", {}],
    ["binary_sensor", "discharge_mosfet", "discharge_mosfet", "power", "on", {}],
    ["sensor", "battery", null, "battery", "91", {}],
    ["sensor", "voltage", null, "voltage", "13.3", {}],
    ["sensor", "current", "current", "current", "0", {}],
    ["sensor", "sensor_1_generic_temperature", "temperature_generic", "temperature", "18.0", {}],
    ["sensor", "sensor_2_mosfet_temperature", "temperature_mosfet", "temperature", "19.0", {}],
    ["sensor", "temperature", null, "temperature", "18.5", {}],
    ["sensor", "delta_cell_voltage", "delta_cell_voltage", "voltage", "0.004", { cell_voltages: [3.333, 3.335, 3.331, 3.333] }],
    ["sensor", "problem_severity", "problem_severity", "enum", "protect", {}],
    ["sensor", "problem_description", "problem_description", null, "Cell undervoltage (protect)", { problems: [{ kind: "cell_uvp", level: "protect", text: "Cell undervoltage" }] }],
    ["sensor", "cell_undervoltage_limit", "limit_cell_uvp", "voltage", "2.5", { unit_of_measurement: "V" }],
  ];
  const hass = { states: {}, entities: {}, devices: { [D]: { id: D, name: "BMS" } } };
  for (const [dom, obj, tk, dc, st, attrs] of rows) {
    const id = `${dom}.${P}_${obj}`;
    hass.states[id] = { entity_id: id, state: st, attributes: Object.assign(dc ? { device_class: dc } : {}, attrs) };
    hass.entities[id] = { entity_id: id, device_id: D, platform: "bms_ble", translation_key: tk || undefined };
  }

  const found = mod.autoDiscoverEntities(hass, D);
  assert.strictEqual(found.temperature, `sensor.${P}_temperature`, "Основна температура — середня, а не окремий датчик");
  assert.strictEqual(found.charge_mosfet, `binary_sensor.${P}_charge_mosfet`);
  assert.strictEqual(found.problem_description, `sensor.${P}_problem_description`);
  const probes = mod.deviceTemperatureProbes(hass, D);
  assert.deepStrictEqual(probes.map((p) => [p.index, p.kind]), [[1, "generic"], [2, "mosfet"]], "Окремі датчики температури впорядковані");
  assert.deepStrictEqual(mod.deviceLimitEntities(hass, D).map((l) => l.key), ["cell_uvp"]);

  for (const lang of ["uk", "en"]) {
    const card = Object.create(mod.HaBmsBleCard.prototype);
    card._config = { entities: { device_id: D } };
    card._hass = hass;
    card._lang = lang;
    card._t = (k) => mod.I18N[lang][k] || k;
    card._tab = "info";
    card._resolvedEntities = { ...found };
    const html = card._renderFullView();
    assert.ok(html.includes(`${mod.I18N[lang].lbl_temp_probe} 1`), `[${lang}] плитка датчика температури 1`);
    assert.ok(html.includes(`${mod.I18N[lang].lbl_temp_probe} 2 · ${mod.I18N[lang].temp_kind_mosfet}`), `[${lang}] плитка датчика MOSFET`);
    assert.ok(html.includes(`data-entity-id="sensor.${P}_sensor_2_mosfet_temperature"`) || html.includes(`sensor.${P}_sensor_2_mosfet_temperature`), `[${lang}] датчик клікабельний`);
    assert.ok(html.includes("Cell undervoltage"), `[${lang}] текст проблеми з problem_description`);
    assert.ok(html.includes(mod.I18N[lang].func_charge_mosfet) && html.includes(mod.I18N[lang].state_blocked), `[${lang}] ключ заряду заблоковано`);
    assert.ok(html.includes(mod.I18N[lang].func_discharge_mosfet) && html.includes(mod.I18N[lang].state_allowed), `[${lang}] ключ розряду дозволено`);
    assert.ok(html.includes(mod.I18N[lang].severity_protect), `[${lang}] рівень проблем`);
    assert.ok(html.includes(mod.I18N[lang].limit_cell_uvp) && html.includes("2.500 V"), `[${lang}] поріг захисту`);
    assert.ok(/class="cell-row balancing" data-cell-idx="1"/.test(html), `[${lang}] балансування за атрибутом balancing_cells`);
    assert.ok(!/class="cell-row balancing" data-cell-idx="0"/.test(html), `[${lang}] неактивна комірка без балансування`);
    // повторне оновлення hass не ламає кеш
    card._hass = { ...hass, states: { ...hass.states } };
    assert.ok(card._renderFullView().includes(`${mod.I18N[lang].lbl_temp_probe} 1`), `[${lang}] після нового hass плитки лишаються`);
  }

  // Старий формат: атрибут cells і без нових сенсорів — нічого не ламається
  const legacy = Object.create(mod.HaBmsBleCard.prototype);
  legacy._config = {};
  legacy._hass = { states: { "binary_sensor.bal": { state: "on", attributes: { cells: "1000" } } }, entities: {} };
  legacy._resolvedEntities = { balancer: "binary_sensor.bal" };
  assert.strictEqual(legacy._cellBitmask(), "1000", "Підтримка старого атрибута cells");
  legacy._t = (k) => mod.I18N.uk[k] || k;
  legacy._tab = "info";
  assert.doesNotThrow(() => legacy._renderFullView(), "Рендер без нових сенсорів не падає");

  console.log("  ✓ BMS_BLE-HA 3.x entities (probes, MOSFET, problems, limits, balancing) verified");
}

// --- 11. Editor, status and wizard texts follow the selected language ---
{
  const cyr = /[а-яіїєґА-ЯІЇЄҐ]/;
  const hass = { language: "en", states: {}, entities: {}, devices: {}, user: { is_admin: true } };
  for (const tab of ["main", "entities"]) {
    const editor = new mod.HaBmsBleCardEditor();
    editor._hass = hass;
    editor._config = { language: "en", entities: { device_id: "dev1" } };
    editor._fullRegistry = { deviceId: "dev1", status: "done", map: {} };
    editor._tab = tab;
    editor._render();
    const html = editor.innerHTML.replace(/<option value="uk"[^>]*>[^<]*<\/option>/g, "").replace(/Українська/g, "");
    assert.ok(!cyr.test(html), `[en] вкладка редактора ${tab} без кирилиці: ${(html.match(/.{0,40}[а-яіїєґА-ЯІЇЄҐ].{0,40}/) || [""])[0]}`);
  }
  const ukEditor = new mod.HaBmsBleCardEditor();
  ukEditor._hass = hass;
  ukEditor._config = { language: "uk", entities: { device_id: "dev1" } };
  ukEditor._fullRegistry = { deviceId: "dev1", status: "done", map: {} };
  ukEditor._tab = "entities";
  ukEditor._render();
  assert.ok(ukEditor.innerHTML.includes(mod.I18N.uk.editor_group_status), "[uk] назва групи сенсорів перекладена");
  assert.ok(ukEditor.innerHTML.includes(mod.I18N.uk.editor_field_voltage), "[uk] назва поля перекладена");

  for (const lang of ["uk", "en"]) {
    const card = Object.create(mod.HaBmsBleCard.prototype);
    card._config = { language: lang };
    card._t = (k) => mod.I18N[lang][k] || k;
    card._resolvedEntities = { current: "sensor.i", charging: "binary_sensor.c" };
    card._hass = { states: { "sensor.i": { state: "5" }, "binary_sensor.c": { state: "on", attributes: {} } }, entities: {} };
    const st = card._statusInfo();
    assert.strictEqual(st.state, "charging", `[${lang}] стан заряду`);
    assert.ok(st.label.startsWith(mod.I18N[lang].status_charging), `[${lang}] підпис статусу перекладено`);
    assert.strictEqual(mod.chargeFlowState(st), "charging", `[${lang}] анімація потоку не залежить від мови`);
  }
  const tEn = (k) => mod.I18N.en[k];
  assert.strictEqual(mod.secondsToHuman(3661, tEn), "1 h 1 min", "[en] тривалість англійською");
  assert.strictEqual(mod.secondsToHuman(3661), "1 год 1 хв", "без t лишається українська");

  // Майстер: назви helper-ів мовою картки, а пошук існуючих — за всіма мовами
  const wiz = new mod.SetupWizard({}, "en");
  const titles = wiz._titles("wizard_title_used", { name: "Bat", periodKey: "stats_today" });
  assert.strictEqual(titles[0], "Bat — used (today)", "[en] назва helper-а англійською");
  assert.ok(titles.includes("Bat — використано (сьогодні)"), "стара українська назва теж шукається (без дублікатів)");
  console.log("  ✓ Editor, status and wizard localization verified");
}

// --- 12. BMS_BLE-HA 3.x: stored energy sensor renamed cycle_capacity → cycle_energy ---
{
  const reg = [
    { device_id: "d1", platform: "bms_ble", unique_id: "bms_ble-AA:BB:CC:DD:EE:FF-cycle_energy", entity_id: "sensor.bat_stored_energy_2", disabled_by: null },
    { device_id: "d1", platform: "bms_ble", unique_id: "bms_ble-AA:BB:CC:DD:EE:FF-cycles", entity_id: "sensor.bat_cycles", disabled_by: null },
  ];
  const map = mod.discoverFromFullRegistry(reg, "d1");
  assert.strictEqual(map.cycle_capacity && map.cycle_capacity.entityId, "sensor.bat_stored_energy_2", "cycle_energy з реєстру → поле cycle_capacity");
  console.log("  ✓ BMS_BLE-HA 3.x cycle_energy registry key verified");
}

// --- 13. BMS_BLE-HA 3.x: дочірні пристрої блоків не вважаються окремими батареями ---
{
  const hass = {
    entities: {
      "sensor.bat_voltage": { entity_id: "sensor.bat_voltage", platform: "bms_ble", device_id: "main" },
      "sensor.bat_pack_1_voltage": { entity_id: "sensor.bat_pack_1_voltage", platform: "bms_ble", device_id: "pack1" },
      "sensor.other_voltage": { entity_id: "sensor.other_voltage", platform: "bms_ble", device_id: "other" },
    },
    devices: { main: { id: "main" }, pack1: { id: "pack1", via_device_id: "main" }, other: { id: "other" } },
  };
  assert.deepStrictEqual(mod.findBmsBleDeviceIds(hass).sort(), ["main", "other"], "блок pack1 відсіяно, дві окремі батареї лишились");
  console.log("  ✓ BMS_BLE-HA 3.x pack child devices excluded from battery list");
}
