(() => {
    "use strict";

    const FP32 = 2 ** 32;
    const DT_RAW = Math.floor(FP32 / 10);
    const MICRO = 1_000_000;
    const MAX_AS = 480;
    const MIN_DOUBLE_CHANCE = 0;
    const MAX_DOUBLE_CHANCE = 100;
    const STEP_AS = 0.001;

    const $ = id => document.getElementById(id);

    let data = null;
    let ageOptions = [];
    let itemOptions = [];

    const breakpointCache = new Map();

    const CACHE_KEYS = {
        AGE: "attackSpeedCalc_age",
        WEAPON: "attackSpeedCalc_weapon",
        ATTACK_SPEED: "attackSpeedCalc_attackSpeed",
        DOUBLE_CHANCE: "attackSpeedCalc_doubleChance",
        BREAKPOINT_PRECISION: "attackSpeedCalc_breakpointPrecision"
    };

    function loadFromCache(key, fallback) {
        try {
            return localStorage.getItem(key) ?? fallback;
        } catch {
            // Storage can be disabled by browser privacy settings or sandboxing.
            return fallback;
        }
    }

    function saveToCache(key, value) {
        try {
            localStorage.setItem(key, value);
        } catch {
            // Storage can be disabled by browser privacy settings or sandboxing.
        }
    }

    function validateData(payload) {
        if (!payload || !payload.ages || typeof payload.ages !== "object") {
            throw new Error("WeaponData.json is missing its age dictionary.");
        }

        if (!Array.isArray(payload.items) || payload.items.length === 0) {
            throw new Error("WeaponData.json contains no items.");
        }

        const keys = new Set();
        const skinPairs = new Map();

        for (const [index, item] of payload.items.entries()) {
            if (!item || !["weapon", "skin"].includes(item.kind)) {
                throw new Error(`Item ${index} has an unsupported kind.`);
            }
            if (typeof item.displayName !== "string" || !item.displayName.trim()) {
                throw new Error(`Item ${index} is missing a display name.`);
            }
            if (!["melee", "ranged"].includes(item.category)) {
                throw new Error(`${item.displayName} has an invalid category.`);
            }
            if (!Number.isInteger(item.index) || item.index < 0) {
                throw new Error(`${item.displayName} has an invalid item index.`);
            }
            if (!Number.isFinite(item.windup) || item.windup <= 0 ||
                !Number.isFinite(item.attackDuration) || item.attackDuration <= 0) {
                throw new Error(`${item.displayName} has invalid weapon timing data.`);
            }
            if (typeof item.isRanged !== "boolean") {
                throw new Error(`${item.displayName} is missing its ranged flag.`);
            }

            if (item.kind === "weapon") {
                if (!Number.isInteger(item.age) || !Object.hasOwn(payload.ages, String(item.age))) {
                    throw new Error(`${item.displayName} refers to an unknown age.`);
                }
                if (item.isRanged !== (item.category === "ranged")) {
                    throw new Error(`${item.displayName} has inconsistent ranged metadata.`);
                }
            } else {
                if (item.age !== null || !Number.isInteger(item.skinId) ||
                    typeof item.baseSetId !== "string" || !item.baseSetId.trim()) {
                    throw new Error(`${item.displayName} has incomplete skin identifiers.`);
                }

                const pair = skinPairs.get(item.skinId) ?? new Set();
                if (pair.has(item.category)) {
                    throw new Error(`Skin ID ${item.skinId} has duplicate ${item.category} entries.`);
                }
                pair.add(item.category);
                skinPairs.set(item.skinId, pair);
            }

            const key = itemKey(item);
            if (keys.has(key)) {
                throw new Error(`Duplicate item key found for ${item.displayName}.`);
            }
            keys.add(key);
        }

        for (const [skinId, categories] of skinPairs) {
            if (!categories.has("melee") || !categories.has("ranged")) {
                throw new Error(`Skin ID ${skinId} is missing its melee or ranged entry.`);
            }
        }

        return payload;
    }

    function ceilDiv(a, b) {
        return Math.floor((a + b - 1) / b);
    }

    function toFd6Raw(value) {
        return Math.floor(value * MICRO);
    }

    function getIncrement(asBonus) {
        const speedMicro = toFd6Raw(1 + asBonus / 100);
        return Math.floor((DT_RAW * speedMicro) / FP32);
    }

    function calculate(asBonus, windup, attackDuration) {
        const inc = getIncrement(asBonus);

        const durationRaw = toFd6Raw(attackDuration);
        const windupRaw = toFd6Raw(windup);

        const firstTicks = Math.max(1, ceilDiv(windupRaw, inc));
        const timerAtFirstHit = firstTicks * inc;
        const normalCooldownTicks = Math.max(1, ceilDiv(durationRaw - timerAtFirstHit, inc));
        const normalTicks = firstTicks + normalCooldownTicks + 1;

        const resetRaw = Math.floor(windupRaw * 3 / 4);
        const gapTicks = Math.max(1, ceilDiv(windupRaw - resetRaw, inc));
        const timerAtSecondHit = resetRaw + gapTicks * inc;
        const postDoubleCooldownTicks = Math.max(1, ceilDiv(durationRaw - timerAtSecondHit, inc));
        const postDoubleTicks = postDoubleCooldownTicks + 1 + firstTicks;
        const doubleTicks = gapTicks + postDoubleTicks;

        return {
            inc,
            speedMultiplier: 1 + asBonus / 100,

            // Normal hit -> next normal hit.
            normalTicks,
            normalCycle: normalTicks / 10,

            // Useful diagnostic values.
            firstTicks,
            timerAtFirstHit,
            normalCooldownTicks,
            normalCooldown: normalCooldownTicks / 10,

            // Double Attack reset.
            resetRaw,
            reset: resetRaw / MICRO,

            // First hit -> second hit.
            gapTicks,
            gap: gapTicks / 10,
            timerAtSecondHit,

            // Second hit -> next normal hit.
            postDoubleCooldownTicks,
            postDoubleTicks,
            afterSecondTicks: postDoubleTicks,
            afterSecond: postDoubleTicks / 10,

            // First hit -> next normal hit after a Double.
            doubleTicks,
            doubleCycle: doubleTicks / 10
        };
    }

    function buildBreakpoints(windup, attackDuration) {
        const normalRows = [];
        const doubleRows = [];
        let previousNormal = null;
        let previousDouble = null;
        const maxIndex = Math.round(MAX_AS / STEP_AS);

        for (let i = 0; i <= maxIndex; i++) {
            const as = i * STEP_AS;
            const timing = calculate(as, windup, attackDuration);

            if (timing.normalTicks !== previousNormal) {
                normalRows.push({ as, ...timing });
                previousNormal = timing.normalTicks;
            }

            if (timing.doubleTicks !== previousDouble) {
                doubleRows.push({ as, ...timing });
                previousDouble = timing.doubleTicks;
            }
        }

        return { normalRows, doubleRows };
    }

    function getBreakpoints(item) {
        const key = `${toFd6Raw(item.windup)}:${toFd6Raw(item.attackDuration)}`;
        let result = breakpointCache.get(key);

        if (!result) {
            result = buildBreakpoints(item.windup, item.attackDuration);
            breakpointCache.set(key, result);
        }

        return result;
    }

    function effectiveTime(t, dc) {
        return (
            t.normalCycle * (1 - dc) +
            t.doubleCycle * dc
        ) / (1 + dc);
    }

    function boundedNumber(value, min, max, fallback = min) {
        const parsed = Number(value);
        if (!Number.isFinite(parsed)) return fallback;
        return Math.max(min, Math.min(max, parsed));
    }

    function normalizeInput(id, min, max) {
        const input = $(id);
        const value = boundedNumber(input.value, min, max, min);
        const normalized = Math.round(value * 10) / 10;
        input.value = normalized.toFixed(1);
        return normalized;
    }

    function formatAs(x) {
        return `${x.toFixed(Number($("breakpointPrecision").value))}%`;
    }

    function formatSec(x, digits = 2) {
        return `${x.toFixed(digits)}s`;
    }

    function escapeHtml(value) {
        return String(value)
            .replaceAll("&", "&amp;")
            .replaceAll("<", "&lt;")
            .replaceAll(">", "&gt;")
            .replaceAll('"', "&quot;")
            .replaceAll("'", "&#039;");
    }

    function ageLabel(age) {
        return data?.ages?.[String(age)] ?? `Age ${age}`;
    }

    function itemKey(item) {
        return `${item.kind}:${item.age ?? "skin"}:${item.category}:${item.index}:${item.baseSetId ?? ""}`;
    }

    function rebuildItemOptions() {
        const age = $("age").value;
        itemOptions = age === "skins"
            ? data.items.filter(item => item.kind === "skin")
            : data.items.filter(item =>
                item.kind === "weapon" && String(item.age) === String(age)
            );

        const sameTimingSkinIds = new Set();
        if (age === "skins") {
            const skinsById = new Map();
            for (const item of itemOptions) {
                const pair = skinsById.get(item.skinId) ?? {};
                pair[item.category] = item;
                skinsById.set(item.skinId, pair);
            }

            for (const [skinId, pair] of skinsById) {
                if (pair.melee && pair.ranged &&
                    toFd6Raw(pair.melee.windup) === toFd6Raw(pair.ranged.windup) &&
                    toFd6Raw(pair.melee.attackDuration) === toFd6Raw(pair.ranged.attackDuration)) {
                    sameTimingSkinIds.add(skinId);
                }
            }
        }

        itemOptions = itemOptions
            .filter(item => !sameTimingSkinIds.has(item.skinId) || item.category === "melee")
            .map(item => sameTimingSkinIds.has(item.skinId) ? { ...item, displayCategory: "melee & ranged" } : item);

        const groups = { sameTiming: [], melee: [], ranged: [] };
        for (const item of itemOptions) {
            const group = age === "skins" && sameTimingSkinIds.has(item.skinId) ? "sameTiming" : item.category;
            groups[group]?.push(item);
        }

        for (const group of Object.values(groups)) {
            group.sort((a, b) =>
                String(a.displayName ?? "").localeCompare(String(b.displayName ?? "")) ||
                a.index - b.index
            );
        }

        const groupLabels = {
            sameTiming: "Melee & Ranged (same timing)",
            melee: "Melee",
            ranged: "Ranged"
        };
        const groupOrder = age === "skins" ? ["sameTiming", "melee", "ranged"] : ["melee", "ranged"];

        $("weapon").innerHTML = groupOrder.map(category => {
            const items = groups[category];
            if (!items.length) return "";
            return `<optgroup label="${groupLabels[category]}">` +
                items.map(item => {
                    const label = `${escapeHtml(item.displayName)} (${item.windup.toFixed(3)}s)`;
                    return `<option value="${escapeHtml(itemKey(item))}">${label}</option>`;
                }).join("") +
                "</optgroup>";
        }).join("");

        const cached = loadFromCache(CACHE_KEYS.WEAPON, "");
        if ([...$("weapon").options].some(o => o.value === cached)) {
            $("weapon").value = cached;
        }
    }

    function getSelectedItem() {
        const key = $("weapon").value;
        return itemOptions.find(item => itemKey(item) === key) ?? itemOptions[0] ?? null;
    }

    function renderAgeOptions() {
        const ages = [...new Set(data.items
            .filter(item => item.kind === "weapon" && item.age !== null && item.age !== 10000)
            .map(item => item.age))]
            .sort((a, b) => a - b);

        ageOptions = ages.map(String);
        $("age").innerHTML = ages.map(age =>
            `<option value="${age}">${escapeHtml(ageLabel(age))}</option>`
        ).join("") + `<option value="skins">Weapon Skins</option>`;
    }

    function statusForBreakpoint(rows, index, currentAs) {
        const row = rows[index];
        const next = rows[index + 1];

        if (currentAs >= row.as && (!next || currentAs < next.as)) {
            return { className: "current", html: '<span class="status reached">CURRENT</span>' };
        }

        if (row.as > currentAs && (!index || rows[index - 1].as <= currentAs)) {
            return { className: "next", html: '<span class="status next-status">NEXT</span>' };
        }

        return { className: "", html: "" };
    }

    function renderNormalTable(currentAs, rows) {
        $("normalRows").innerHTML = rows.map((row, index) => {
            const status = statusForBreakpoint(rows, index, currentAs);
            return `<tr class="${status.className}">
                <td>${formatAs(row.as)}</td>
                <td>${formatSec(row.normalCycle)}</td>
                <td>${row.normalTicks}</td>
                <td>${status.html}</td>
            </tr>`;
        }).join("");
    }

    function renderDoubleTable(currentAs, rows) {
        $("doubleRows").innerHTML = rows.map((row, index) => {
            const status = statusForBreakpoint(rows, index, currentAs);
            return `<tr class="${status.className}">
                <td>${formatAs(row.as)}</td>
                <td>${formatSec(row.doubleCycle)}</td>
                <td>${formatSec(row.gap)}</td>
                <td>${formatSec(row.afterSecond)}</td>
                <td>${status.html}</td>
            </tr>`;
        }).join("");
    }

    function renderTargets(rows, currentAs, currentTiming, dc) {
        const nowEffective = effectiveTime(currentTiming, dc);
        const upcoming = rows.filter(row => row.as > currentAs).slice(0, 3);

        $("targets").innerHTML = upcoming.length
            ? upcoming.map(row => {
                const effective = effectiveTime(row, dc);
                const gain = nowEffective > 0 ? (1 - effective / nowEffective) * 100 : 0;
                return `<div class="target">
                    <strong>${formatAs(row.as)}</strong>
                    <span>${formatSec(row.doubleCycle)} double cycle · ${formatSec(effective, 3)}/hit · ${gain.toFixed(1)}% faster effective timing</span>
                </div>`;
            }).join("")
            : '<div class="target"><strong>+480.0%</strong><span>No further Double Attack breakpoint within the configured gear cap.</span></div>';
    }

    function renderEmptyState(message) {
        document.body.innerHTML = `
            <main class="page">
                <section class="panel empty-state">
                    <h1>No weapon timing data</h1>
                    <p>${escapeHtml(message)}</p>
                </section>
            </main>`;
    }

    function render() {
        const item = getSelectedItem();
        if (!item) {
            renderEmptyState("No weapon or skin is available for the selected age.");
            return;
        }

        const as = boundedNumber($("attackSpeed").value, 0, MAX_AS, 0);
        const dc = boundedNumber($("doubleChance").value, MIN_DOUBLE_CHANCE, MAX_DOUBLE_CHANCE, 0) / 100;
        const timing = calculate(as, item.windup, item.attackDuration);
        const name = item.displayName;
        const category = item.displayCategory ?? item.category;
        const breakpoints = getBreakpoints(item);

        $("windup").textContent = `${item.windup.toFixed(3)}s`;
        $("skinWeapon").textContent = `${name} · ${category} · ${item.attackDuration.toFixed(3)}s duration`;
        $("normalCycle").textContent = formatSec(timing.normalCycle);
        $("hitGap").textContent = formatSec(timing.gap);
        $("doubleCycle").textContent = formatSec(timing.doubleCycle);

        $("speedMultiplier").textContent = `${timing.speedMultiplier.toFixed(6)}×`;
        $("increment").textContent = `${(timing.inc / MICRO).toFixed(6)}s/tick`;
        $("firstTicks").textContent = timing.firstTicks;
        $("recoveryTicks").textContent = timing.normalCooldownTicks;
        $("idleTicks").textContent = 1;
        $("effectiveTime").textContent = `${effectiveTime(timing, dc).toFixed(3)}s`;

        $("doubleHeading").textContent = `${name} · ${category} Double Attack`;
        $("windupTag").textContent = `${item.windup.toFixed(3)}s windup · ${item.attackDuration.toFixed(3)}s duration`;

        renderNormalTable(as, breakpoints.normalRows);
        renderDoubleTable(as, breakpoints.doubleRows);
        renderTargets(breakpoints.doubleRows, as, timing, dc);
    }

    async function init() {
        try {
            const response = await fetch("WeaponData.json");
            if (!response.ok) throw new Error(`WeaponData.json returned ${response.status}.`);

            data = validateData(await response.json());
            renderAgeOptions();

            const cachedAge = loadFromCache(CACHE_KEYS.AGE, String(ageOptions[0]));
            $("age").value = ["skins", ...ageOptions].includes(cachedAge)
                ? cachedAge
                : String(ageOptions[0]);

            rebuildItemOptions();

            const cachedAttackSpeed = boundedNumber(loadFromCache(CACHE_KEYS.ATTACK_SPEED, "0.0"), 0, MAX_AS, 0);
            const cachedDoubleChance = boundedNumber(loadFromCache(CACHE_KEYS.DOUBLE_CHANCE, "0.0"), MIN_DOUBLE_CHANCE, MAX_DOUBLE_CHANCE, 0);
            $("attackSpeed").value = cachedAttackSpeed.toFixed(1);
            $("doubleChance").value = cachedDoubleChance.toFixed(1);

            const cachedPrecision = loadFromCache(CACHE_KEYS.BREAKPOINT_PRECISION, "3");
            $("breakpointPrecision").value = ["1", "3"].includes(cachedPrecision) ? cachedPrecision : "3";

            $("age").addEventListener("change", () => {
                saveToCache(CACHE_KEYS.AGE, $("age").value);
                rebuildItemOptions();
                render();
            });

            $("weapon").addEventListener("change", () => {
                saveToCache(CACHE_KEYS.WEAPON, $("weapon").value);
                render();
            });

            $("breakpointPrecision").addEventListener("change", () => {
                saveToCache(CACHE_KEYS.BREAKPOINT_PRECISION, $("breakpointPrecision").value);
                render();
            });

            $("attackSpeed").addEventListener("input", () => {
                saveToCache(CACHE_KEYS.ATTACK_SPEED, $("attackSpeed").value);
                render();
            });
            $("attackSpeed").addEventListener("change", () => {
                const value = normalizeInput("attackSpeed", 0, MAX_AS);
                saveToCache(CACHE_KEYS.ATTACK_SPEED, value.toFixed(1));
                render();
            });

            $("doubleChance").addEventListener("input", () => {
                saveToCache(CACHE_KEYS.DOUBLE_CHANCE, $("doubleChance").value);
                render();
            });
            $("doubleChance").addEventListener("change", () => {
                const value = normalizeInput("doubleChance", MIN_DOUBLE_CHANCE, MAX_DOUBLE_CHANCE);
                saveToCache(CACHE_KEYS.DOUBLE_CHANCE, value.toFixed(1));
                render();
            });

            render();
        } catch (error) {
            console.error(error);
            renderEmptyState(`Could not load WeaponData.json: ${error.message}`);
        }
    }

    init();
})();