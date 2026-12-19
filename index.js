"use strict";

const { Catalog } = require("./lib/catalog");

const settings = require("./lib/config");
const protocol = require("./lib/protocol");

const { spawnHostility } = require("./lib/npc");

const { collectionPassives } = require("./lib/planner");
const { Optimizer } = require("./lib/optimizer");
const { buildChanges, matches } = require("./lib/changes");
const dreadspire = require("./lib/dreadspire");

const damage = require("./lib/damage");

const { METHOD: ABNORMALITY_METHOD } = require("./lib/abnormality");

const { staticScore } = require("./lib/effects");

const { NAME, toolboxLanguage, text, statName, settingsStructure } = require("./lib/i18n");

const READ_REAL = {
    order: 1000,
    filter: {
        fake: false,
        modified: null,
        silenced: null
    }
};

const COMMANDS = ["bcards", "bosscards"];

class ClientMod {
    constructor(mod) {
        this.mod = mod;
        this.language = toolboxLanguage();
        const t = (key, values) => text(this.language, key, values);

        this.catalog = new Catalog((...args) => mod.queryData(...args), t);

        this.onReady = () => this.catalog.load().catch(error => mod.error(t("datacenterError", {
            error: error.message || error
        })));

        mod.clientInterface.once("ready", this.onReady);
    }

    saveState() {
        return this.catalog.loaded ? {
            catalog: this.catalog
        } : null;
    }

    loadState(state) {
        if (!state?.catalog?.loaded) return;

        if (!state.catalog.abnormalities || !state.catalog.ignoredProcIds) return;

        if (state.catalog.collectionEffectRevision !== this.catalog.collectionEffectRevision) return;

        for (const key of [
            "cards",
            "passives",
            "levels",
            "combines",
            "bosses",
            "speciesNames",
            "abnormalities",
            "ignoredProcIds",
            "skillProfiles",
            "loaded"
        ]) {
            if (state.catalog[key] !== undefined) {
                this.catalog[key] = state.catalog[key];
            }
        }

        if (state.catalog.npcClassificationRevision === this.catalog.npcClassificationRevision) {
            this.catalog.npcZones = state.catalog.npcZones;
        }

        this.catalog.promise = Promise.resolve(this.catalog);
    }

    destructor() {
        this.mod.clientInterface.removeListener("ready", this.onReady);
    }
}

class NetworkMod {
    constructor(mod) {
        this.mod = mod;
        this.language = toolboxLanguage();
        this.catalog = mod.clientMod.catalog;
        this.optimizer = new Optimizer(this.catalog);
        mod.settings = settings.normalize(mod.settings);
        this.destroyed = false;
        this.gui = null;
        this.hooks = [];
        this.scheduled = null;
        this.pending = null;
        this.epoch = 0;
        this.reset();

        if (mod.majorPatchVersion < 92 || mod.majorPatchVersion > 100) {
            mod.error(this.t("unsupportedClient"));

            return;
        }

        protocol.install(mod);
        this.installHooks();

        mod.command.add(COMMANDS, {
            $default: () => this.showGui(),
            ui: () => this.showGui(),
            on: () => this.updateSettings({
                ...mod.settings,
                enabled: true
            }),
            off: () => this.updateSettings({
                ...mod.settings,
                enabled: false
            }),
            status: () => this.message(this.status()),
            refresh: () => {
                this.requestSelection();
                this.cardsReady = false;
                this.combinesReady = false;
                this.requestSnapshots(true);
            },
            apply: () => this.requestSelection(),
            preview: () => this.preview(),
            help: () => this.message(this.t("help"))
        });

        const game = mod.game;

        if (game?.me?.gameId) {
            this.me = {
                gameId: game.me.gameId,
                templateId: game.me.templateId,
                job: game.me.templateId % 100 - 1,
                alive: game.me.alive,
                status: game.me.status,
                loc: null
            };

            this.loading = Boolean(game.isInLoadingScreen);
            this.continent = Number(game.me.zone || 0);
            this.requestSnapshots();
            this.loadDamageSkills();
        }

        this.catalog.load().then(async () => {
            if (this.destroyed) return;

            const epoch = this.epoch;

            this.debug(this.t("catalogLoaded", {
                cards: this.catalog.cards.size,
                collections: this.catalog.combines.size,
                bosses: this.catalog.bosses.size
            }));

            this.captureStatLoadout();
            this.preloadDungeon();
            await Promise.all([...this.mobs.values()].filter(mob => mob.hostile !== false || mob.rank === 3)
                .map(mob => this.inspectMob(
                    mob,
                    mob.rank === 3,
                    false
                )));

            if (this.destroyed || this.epoch !== epoch) return;

            if (!this.isEligible(this.target)) {
                this.chooseTarget();
            }

            this.schedule();
        }).catch(error => this.message(this.t("datacenterError", {
            error: error.message || error
        })));
    }

    reset() {
        this.cancelTimers();
        this.optimizer.reset();
        this.epoch++;
        this.continent = 0;
        this.dungeon = null;
        this.warmupQueued = false;
        this.calculating = null;
        this.forecast = null;

        this.me = {
            gameId: null,
            job: -1,
            alive: false,
            status: 0,
            loc: null
        };

        this.loading = true;
        this.lifeEpoch = 0;
        this.revivalPending = false;
        this.registered = new Map();
        this.presets = new Map();
        this.currentPreset = 0;
        this.collectionLevel = 0;
        this.activeCombines = new Set();
        this.cardsReady = false;
        this.combinesReady = false;
        this.mobs = new Map();
        this.goneMobs = new Set();
        this.target = null;
        this.selectionPending = false;
        this.selectionPlan = null;
        this.appliedPassiveOrder = null;
        this.playerStats = null;
        this.statSources = null;
        this.damageSkills = [];
        this.learnedSkillRanks = null;
        this.learnedPassives = new Set();
        this.equipmentBuffer = null;
        this.equipment = null;
        this.damagePassives = [];
        this.damagePassivesRequest = null;
        this.damagePassivesLoading = false;
        this.activeProcBuffs = new Set();
        this.blocked = false;
        this.lastNotice = "";
        this.lastSnapshotRequest = 0;
        this.lastMovementCheck = 0;
    }

    hook(name, version, callback, optional = false) {
        try {
            this.hooks.push(this.mod.hook(name, version, READ_REAL, callback));
        } catch (error) {
            if (!optional) throw error;

            this.debug(this.t("optionalPacketMissing", {
                name,
                error: error.message
            }));
        }
    }

    installHooks() {
        this.hook("S_LOGIN", "*", event => {
            this.reset();

            this.me = {
                gameId: event.gameId,
                templateId: event.templateId,
                job: event.templateId % 100 - 1,
                alive: event.alive,
                status: event.status,
                loc: null
            };

            this.loadDamageSkills();
        });

        this.hook("S_RETURN_TO_LOBBY", "event", () => this.reset());

        this.hook("S_SKILL_LIST", 2, event => {
            if (this.me.gameId === null) return;

            const previous = this.learnedSkillRanks;

            this.learnedSkillRanks = damage.skillRanks(event.skills, previous);

            if (previous && [...this.learnedSkillRanks].some(([id, rank]) => previous.get(id) !== rank)) {
                this.invalidateCalculation();
            }

            for (const skill of event.skills) {
                const id = Number(skill.id);

                if (!skill.active && Number.isSafeInteger(id) && id > 0) {
                    this.learnedPassives.add(id);
                }
            }

            this.loadDamagePassives();
            this.schedule();
        });

        this.hook("S_LOAD_TOPO", 3, event => {
            if (this.pending) {
                this.cardsReady = false;
                this.combinesReady = false;
            }

            this.cancelTimers();

            if (this.optimizer.job) this.optimizer.stop();

            this.dungeon = null;
            this.optimizer.cancelWarmup();
            this.continent = Number(event.zone || 0);
            this.cancelSelection();
            this.epoch++;
            this.loading = true;
            this.me.loc = null;
            this.mobs.clear();
            this.goneMobs.clear();
            this.target = null;
            this.blocked = false;
            this.lastNotice = "";
            this.lastSnapshotRequest = 0;
        });

        this.hook("S_SPAWN_ME", 3, event => {
            const wasLoading = this.loading;
            const wasAlive = this.me.alive;
            const wasReviving = this.revivalPending;

            this.loading = false;
            this.me.loc = event.loc;
            this.setAlive(event.alive);
            this.revivalPending = !event.alive;
            this.preloadDungeon();

            if (!this.cardsReady || !this.combinesReady) {
                this.requestSnapshots(true);
            }

            if (!this.damageSkills.length) {
                this.loadDamageSkills();
            }

            if (wasLoading) {
                for (const mob of this.mobs.values()) {
                    if (!mob.npc) {
                        this.inspectMob(mob);
                    }
                }
            }

            if (wasLoading || !this.target) {
                this.chooseTarget(wasAlive && !wasReviving);
            }

            this.schedule();
        });

        this.hook("S_USER_STATUS", 3, event => {
            if (!this.isMe(event.gameId)) return;

            const previous = this.me.status;

            this.me.status = event.status;

            if (previous === 1 && event.status !== 1) {
                this.blocked = false;

                if (this.selectionPending) this.resumeAfterCombat();
            }

            this.schedule();
        });

        this.hook("S_CREATURE_LIFE", 3, event => {
            if (this.isMe(event.gameId)) {
                this.setAlive(event.alive);

                if (event.alive && (!this.cardsReady || !this.combinesReady)) {
                    this.requestSnapshots(true);
                }

                this.schedule();
            } else if (!event.alive) {
                this.removeMob(event.gameId);
            }
        });

        this.hook("C_PLAYER_LOCATION", 5, event => {
            this.me.loc = event.loc;
        });

        this.hook("S_NPC_LOCATION", "*", event => {
            const mob = this.mobs.get(event.gameId);

            if (mob) {
                mob.loc = event.loc;
            }
        }, true);

        this.hook("S_DUNGEON_EVENT_MESSAGE", 2, event => {
            if (this.continent === dreadspire.CONTINENT) this.prepareChallenge(dreadspire.fromMessage(event.message));
        }, true);

        this.hook("S_SPAWN_NPC", "*", event => {
            if (event.status === 4) {
                this.removeMob(event.gameId);

                return;
            }

            if (this.continent === dreadspire.CONTINENT && event.huntingZoneId === dreadspire.ZONE && dreadspire.bossTemplate(event.templateId)) {
                this.prepareChallenge(event.templateId);

                return;
            }

            if (event.villager || event.owner && event.owner !== 0n) return;

            this.goneMobs.delete(event.gameId);

            if (event.replaceId && event.replaceId !== 0n) {
                this.removeMob(event.replaceId);
            }

            const old = this.mobs.get(event.gameId);

            const mob = {
                ...old,
                gameId: event.gameId,
                zone: event.huntingZoneId,
                template: event.templateId,
                loc: event.loc,
                hostile: spawnHostility(event),
                npc: old && old.zone === event.huntingZoneId && old.template === event.templateId ? old.npc : null,
                rank: old?.rank || 1
            };

            this.mobs.set(mob.gameId, mob);

            if (this.target?.gameId === mob.gameId) {
                this.target = mob.npc ? mob : null;

                if (!this.target) this.cancelSelection();
            }

            if (mob.npc && !old?.loc && this.isEligible(mob)) {
                this.chooseTarget();
            }

            if (mob.hostile !== false || mob.rank === 3) {
                this.inspectMob(mob);
            } else if (this.target === mob) {
                this.chooseTarget();
            }
        });

        this.hook("S_DESPAWN_NPC", 3, event => this.removeMob(event.gameId));

        this.hook("S_BOSS_GAGE_INFO", 3, event => {
            if (BigInt(event.curHp) <= 0n) {
                this.removeMob(event.id);

                return;
            }

            this.gauge(event.id, event.huntingZoneId, event.templateId);
        });

        this.hook("S_BOSS_GAGE_STACK_INFO", 1, event => this.gauge(event.gameId, event.huntingZoneId, event.templateId));

        this.hook("S_CREATURE_CHANGE_HP", "*", event => {
            if (BigInt(event.curHp) <= 0n) {
                this.removeMob(event.target);
            }
        });

        this.hook("S_ITEMLIST", this.mod.majorPatchVersion >= 96 ? 4 : 3, event => {
            if (!this.isMe(event.gameId) || event.container !== 14) return;

            if (event.first) this.equipmentBuffer = [];

            if (!this.equipmentBuffer) return;

            this.equipmentBuffer.push(...event.items.map(item => ({
                id: item.id,
                passives: [
                    ...(item.passivitySets?.[item.passivitySet]?.passivities || []),
                    ...(item.mergedPassivities || [])
                ].filter(id => id > 0),
                crystals: (item.crystals || []).filter(id => id > 0)
            })));

            if (!event.more) {
                this.equipment = this.equipmentBuffer;
                this.equipmentBuffer = null;
                this.loadDamagePassives();
            }
        }, true);

        this.hook("S_PLAYER_STAT_UPDATE", "*", event => {
            this.playerStats = damage.playerStats(event);

            this.statSources = {
                procs: [...this.activeProcBuffs]
            };

            this.captureStatLoadout();

            if (this.selectionPending || this.me.status !== 1) this.schedule();
        });

        for (const name of ["S_ABNORMALITY_BEGIN", "S_ABNORMALITY_REFRESH"]) {
            this.hook(name, "*", event => {
                if (this.isMe(event.target)) {
                    this.activeProcBuffs.add(event.id);
                }
            }, true);
        }

        this.hook("S_ABNORMALITY_END", "*", event => {
            if (this.isMe(event.target)) {
                this.activeProcBuffs.delete(event.id);
            }
        }, true);

        for (const name of [
            "C_MOUNT_CARD",
            "C_UNMOUNT_CARD",
            "C_ACTIVATE_CARD_COMBINE_LIST",
            "C_DEACTIVATE_CARD_COMBINE_LIST",
            "C_CHANGE_CARD_PRESET"
        ]) {
            this.hook(name, name === "C_CHANGE_CARD_PRESET" ? "event" : 1, () => {
                this.appliedPassiveOrder = null;

                if (this.forecast) this.forecast.cancelled = true;

                this.cancelSelection();
            });
        }

        this.hook("S_CARD_DATA", 1, event => {
            if (!this.isMe(event.gameId)) return;

            const changedPreset = (this.cardsReady || this.selectionPlan?.started) && this.currentPreset !== event.currentPreset;

            if (changedPreset) {
                if (this.forecast) this.forecast.cancelled = true;

                this.cancelSelection();
            }

            this.registered = new Map(event.cards.map(card => [card.id, card.num]));
            this.presets = new Map(event.presets.map(preset => [preset.preset, new Set(preset.equippedCards.map(card => card.id))]));
            this.currentPreset = event.currentPreset;
            this.collectionLevel = event.collectionLevel;
            this.cardsReady = true;
            this.captureStatLoadout();
            this.confirmFromSnapshot("card");
        });

        this.hook("S_REGISTER_CARD", 1, event => {
            if (this.registered.get(event.id) !== event.num) this.invalidateCalculation();

            this.registered.set(event.id, event.num);
            this.schedule();
        });

        this.hook("S_CARD_COLLECTION_BOOK_LEVEL_UP", 1, event => {
            if (this.collectionLevel !== event.collectionLevel) this.invalidateCalculation();

            this.collectionLevel = event.collectionLevel;
            this.schedule();
        });

        this.hook("S_CHANGE_CARD_PRESET", 1, event => {
            const previous = this.currentPreset;

            this.currentPreset = event.preset;

            if (previous === event.preset || !this.cardsReady && !this.selectionPlan?.started) return;

            this.lastNotice = "";

            if (this.forecast) this.forecast.cancelled = true;

            this.cancelSelection();
            this.scheduleWarmup();
        });

        this.hook("S_CARD_DATA_RESET", 1, () => {
            this.cancelTimers();
            this.cancelSelection();
            this.registered.clear();
            this.presets.clear();
            this.activeCombines.clear();
            this.cardsReady = false;
            this.combinesReady = false;
            this.requestSnapshots();
        });

        for (const [name, add] of [
            ["S_MOUNT_CARD", true],
            ["S_UNMOUNT_CARD", false]
        ]) {
            this.hook(name, 1, event => {
                if (!this.presets.has(event.preset)) {
                    this.presets.set(event.preset, new Set());
                }

                const cards = this.presets.get(event.preset);

                if (add) {
                    cards.add(event.id);
                } else {
                    cards.delete(event.id);
                }

                this.acknowledge(name, event);
            });
        }

        this.hook("S_ACTIVATE_CARD_COMBINE_LIST_DATA", 1, event => {
            if (!this.isMe(event.gameId)) return;

            this.activeCombines = new Set(event.combineList.map(combine => combine.id));
            this.combinesReady = true;
            this.captureStatLoadout();
            this.confirmFromSnapshot("collection");
        });

        for (const [name, add] of [
            ["S_ACTIVATE_CARD_COMBINE_LIST", true],
            ["S_DEACTIVATE_CARD_COMBINE_LIST", false]
        ]) {
            this.hook(name, 1, event => {
                if (add) {
                    this.activeCombines.add(event.id);
                } else {
                    this.activeCombines.delete(event.id);
                }

                this.acknowledge(name, event);
            });
        }
    }

    isMe(id) {
        return this.me.gameId !== null && id === this.me.gameId;
    }

    setAlive(alive) {
        this.me.alive = alive;

        if (alive) return;

        this.lifeEpoch++;
        this.revivalPending = true;
        this.optimizer.cancelWarmup();
        this.cancelSelection();

        if (this.pending) {
            this.cardsReady = false;
            this.combinesReady = false;
        }

        this.cancelTimers();
    }

    async loadDamagePassives() {
        if (!this.equipment && !this.learnedPassives.size) return;

        const equipment = this.equipment || [];
        const learned = [...this.learnedPassives].sort((a, b) => a - b);
        const request = { key: JSON.stringify([equipment, learned]) };

        if (request.key === this.damagePassivesRequest?.key) return;

        this.invalidateCalculation();

        this.damagePassivesRequest = request;
        this.damagePassivesLoading = true;

        try {
            const passives = await this.catalog.damagePassives(equipment, learned);

            if (this.destroyed || this.damagePassivesRequest !== request) return;

            this.damagePassives = passives;
        } catch (error) {
            if (this.destroyed || this.damagePassivesRequest !== request) return;

            this.damagePassivesRequest = null;
            this.damagePassives = [];
            this.debug(`Damage passives: ${error.message || error}`);
        }

        this.damagePassivesLoading = false;
        this.schedule();
    }

    async loadDamageSkills() {
        const epoch = this.epoch;
        const templateId = this.me.templateId;

        if (!templateId) return;

        try {
            const skills = await this.catalog.damageSkills(templateId);

            if (this.destroyed || epoch !== this.epoch || templateId !== this.me.templateId) return;

            this.damageSkills = skills;
            this.schedule();
        } catch (error) {
            this.debug(`SkillData ${templateId}: ${error.message || error}`);
        }
    }

    invalidateCalculation() {
        this.optimizer.cancelWarmup();
        this.calculating = null;

        if (!this.selectionPlan?.started) this.selectionPlan = null;
    }

    cancelSelection() {
        this.clearSnapshotRetry();
        this.scheduled = null;
        this.calculating = null;
        this.selectionPending = false;
        this.selectionPlan = null;
    }

    releaseTarget() {
        this.target = null;

        // A partially applied set must survive its target until it is confirmed or superseded.
        if (!this.selectionPlan?.started) this.cancelSelection();
    }

    requestSelection(allowed = true) {
        this.cancelSelection();
        this.selectionPending = Boolean(allowed && this.target && this.me.alive && this.mod.settings.enabled);

        if (this.selectionPending) this.optimizer.cancelWarmup();

        this.blocked = false;
        this.lastNotice = "";
        this.schedule();
    }

    async preloadDungeon() {
        if (this.loading || !this.catalog.loaded || !this.continent || !this.mod.settings.enabled) return;

        const epoch = this.epoch;

        try {
            const dungeon = await this.catalog.preloadDungeon(this.continent);

            if (this.destroyed || epoch !== this.epoch || !dungeon?.size) return;

            this.dungeon = dungeon;
            this.scheduleWarmup();
        } catch (error) {
            this.debug(`ContinentData: ${error.message || error}`);
        }
    }

    scheduleWarmup() {
        if (!this.dungeon || this.warmupQueued || this.destroyed) return;

        this.warmupQueued = true;
        queueMicrotask(() => {
            this.warmupQueued = false;
            this.warmDungeon().catch(error => this.debug(`Warmup: ${error.message || error}`));
        });
    }

    async warmDungeon() {
        const config = this.mod.settings;

        if (!this.dungeon || this.destroyed || this.loading || !this.me.alive || !config.enabled || this.blocked ||
            this.selectionPending || this.pending || this.calculating) return;

        const inputs = new Map();
        const floors = new Map();
        const registered = new Map(this.registered);
        const equipped = new Set(this.presets.get(this.currentPreset));
        const activeCombines = new Set(this.activeCombines);

        for (const [zone, templates] of this.dungeon) {
            for (const [template, npc] of templates) {
                if (!npc.isBoss && !(config.includeBams && npc.isBam)) continue;

                const key = `${npc.size}:${config.useSpecies ? npc.species : 0}`;

                if (!inputs.has(key)) {
                    const input = this.prepareInput(npc);

                    if (!input) return;

                    inputs.set(key, {
                        ...input,
                        registered,
                        equipped,
                        activeCombines
                    });
                }

                if (this.continent === dreadspire.CONTINENT && zone === dreadspire.ZONE && npc.isBoss) {
                    floors.set(template, key);
                }
            }
        }

        if (!inputs.size) return;

        const sequence = [...floors.keys()].sort((a, b) => a - b).map(template => floors.get(template));

        await this.optimizer.warm(inputs, sequence);
    }

    clearForecast() {
        if (this.forecastTimer) this.mod.clearTimeout(this.forecastTimer);

        if (this.target === this.forecast) this.target = null;

        this.forecastTimer = null;
        this.forecast = null;
    }

    async prepareChallenge(phantom) {
        const template = dreadspire.bossTemplate(phantom);

        if (!template || this.continent !== dreadspire.CONTINENT || !this.me.alive || this.destroyed ||
            !this.mod.settings.enabled || !this.mod.settings.detectOnSpawn || this.forecast?.template === template) return;

        if (this.target && this.target !== this.forecast) return;

        if (this.target) {
            this.target = null;
            this.cancelSelection();
        }

        this.clearForecast();

        const prediction = {
            gameId: `phantom-${phantom}`,
            zone: dreadspire.ZONE,
            template,
            rank: 3,
            npc: null
        };
        const life = this.lifeEpoch;

        this.forecast = prediction;
        this.forecastTimer = this.mod.setTimeout(() => {
            if (this.target === prediction) this.releaseTarget();

            this.clearForecast();
        }, 45000);

        try {
            await this.catalog.load();

            if (this.forecast !== prediction) return;

            if (!this.catalog.bosses.has(`${prediction.zone}:${template}`)) {
                this.clearForecast();

                return;
            }

            const npc = await this.catalog.npc(prediction.zone, template);

            if (this.forecast !== prediction || this.target) return;

            if (!npc?.isBoss || !this.mod.settings.detectOnSpawn || !this.mod.settings.enabled) {
                this.clearForecast();

                return;
            }

            prediction.npc = npc;
            this.target = prediction;
            this.requestSelection(life === this.lifeEpoch && !prediction.cancelled);
        } catch (error) {
            if (this.forecast === prediction) this.clearForecast();

            this.debug(`Dreadspire: ${error.message || error}`);
        }
    }

    async inspectMob(mob, confirmedBoss = mob.rank === 3, reselect = true) {
        if (!this.catalog.loaded || mob.hostile === false && !confirmedBoss) return;

        const epoch = this.epoch;
        const lifeEpoch = this.lifeEpoch;
        const wasAlive = this.me.alive;

        // A gauge can promote the shared NPC record during this lookup.
        const wasEligible = this.isEligible(mob);

        try {
            const npc = await this.catalog.npc(mob.zone, mob.template, confirmedBoss);

            if (this.destroyed || epoch !== this.epoch || this.mobs.get(mob.gameId) !== mob) return;

            mob.npc = npc;

            if (reselect && (wasEligible !== this.isEligible(mob) || this.target === mob && !this.isEligible(mob))) {
                this.chooseTarget(wasAlive && lifeEpoch === this.lifeEpoch);
            }
        } catch (error) {
            this.debug(`NpcData ${mob.zone}:${mob.template}: ${error.message || error}`);
        }
    }

    gauge(gameId, zone, template) {
        if (this.goneMobs.has(gameId)) return;

        let mob = this.mobs.get(gameId);

        if (!mob) {
            mob = {
                gameId,
                zone,
                template,
                loc: null,
                rank: 3,
                npc: null
            };

            this.mobs.set(gameId, mob);
        }

        const wasSelectable = this.canTarget(mob);

        mob.rank = 3;

        if (!wasSelectable && this.canTarget(mob) && this.target?.gameId !== gameId) {
            this.chooseTarget();
        }

        if (!mob.npc || !mob.npc.isBoss) {
            this.inspectMob(mob, true);
        }
    }

    distance(mob) {
        if (!mob.loc || !this.me.loc) return Infinity;

        return Math.hypot(mob.loc.x - this.me.loc.x, mob.loc.y - this.me.loc.y, mob.loc.z - this.me.loc.z);
    }

    isEligible(mob) {
        return Boolean(mob?.npc && (mob.hostile !== false || mob.rank === 3) && (mob.npc.isBoss || this.mod.settings.includeBams && mob.npc.isBam));
    }

    canTarget(mob) {
        const config = this.mod.settings;

        return this.isEligible(mob) && (mob.rank === 3 || config.detectOnSpawn && this.distance(mob) <= config.detectionRange * 100);
    }

    chooseTarget(allowed = true) {
        let best = null;

        for (const mob of this.mobs.values()) {
            if (!this.canTarget(mob)) continue;

            if (!best || this.distance(mob) < this.distance(best)) {
                best = mob;
            }
        }

        if (this.forecast && best) {
            const prepared = (this.target === this.forecast || this.forecast.cancelled) && best.zone === this.forecast.zone && best.template === this.forecast.template;

            this.clearForecast();

            if (prepared) {
                this.target = best;

                return;
            }
        }

        if (!best && this.forecast && this.target === this.forecast && this.mod.settings.detectOnSpawn) return;

        if (best?.gameId === this.target?.gameId) return;

        if (!best) return this.releaseTarget();

        this.target = best;
        this.requestSelection(allowed);
        this.debug(this.t("targetDebug", {
            zone: best.zone,
            template: best.template,
            species: best.npc.species,
            kind: best.npc.isBoss ? "boss" : "BAM",
            rank: best.rank
        }));
    }

    removeMob(id) {
        const wasEligible = this.isEligible(this.mobs.get(id));

        this.goneMobs.add(id);

        if (this.goneMobs.size > 4096) {
            this.goneMobs.delete(this.goneMobs.values().next().value);
        }

        this.mobs.delete(id);

        if (this.target?.gameId === id) this.releaseTarget();

        if (wasEligible) {
            this.chooseTarget();
        }
    }

    requestSnapshots(force = false) {
        if (this.me.gameId === null || this.loading || !force && Date.now() - this.lastSnapshotRequest < 1500) return;

        this.lastSnapshotRequest = Date.now();

        try {
            this.mod.send("C_REQUEST_OTHERS_CARD_DATA_WITH_GAMEID", 1, {
                gameId: this.me.gameId
            });

            this.mod.send("C_REQUEST_MY_ACTIVATE_CARD_COMBINE_LIST_DATA", 1, {});
        } catch (error) {
            this.message(this.t("snapshotError", {
                error: error.message
            }));
        }
    }

    resumeAfterCombat() {
        // A short fight can end before the acknowledgement deadline.
        if (this.pending) {
            this.recoverBatch(this.pending);
        } else if (this.selectionPlan?.started && (!this.cardsReady || !this.combinesReady)) {
            this.requestSnapshots(true);
        } else return;

        if (this.cardsReady && this.combinesReady) return;

        // Retry only the state request. Never resend a change without checking the actual slots.
        this.clearSnapshotRetry();
        this.snapshotRetry = this.mod.setTimeout(() => {
            this.snapshotRetry = null;

            if (this.selectionPending && (!this.cardsReady || !this.combinesReady)) this.requestSnapshots(true);
        }, this.mod.settings.acknowledgementTimeout);
    }

    clearSnapshotRetry() {
        if (this.snapshotRetry != null) this.mod.clearTimeout(this.snapshotRetry);

        this.snapshotRetry = null;
    }

    activeCollectionPassives() {
        return collectionPassives(
            this.catalog,
            this.registered
        )
            .filter(combine => this.activeCombines.has(combine.id))
            .flatMap(combine => combine.passiveIds);
    }

    captureStatLoadout() {
        if (!this.statSources || !this.cardsReady) return;

        const equipped = this.presets.get(this.currentPreset);

        if (!this.statSources.cards && equipped) {
            this.statSources.cards = [...equipped];
        }

        if (!this.statSources.combines && this.combinesReady && this.catalog.loaded) {
            this.statSources.combines = this.activeCollectionPassives();
        }
    }

    preparePlan() {
        if (!this.catalog.loaded || !this.isEligible(this.target) || !this.cardsReady) return null;

        if (this.target !== this.forecast && this.mobs.get(this.target.gameId) !== this.target) return null;

        return this.prepareInput(this.target.npc);
    }

    prepareInput(npc) {
        if (!this.catalog.loaded || !this.cardsReady) return null;

        if (this.mod.settings.manageCombines && !this.combinesReady) return null;

        const limits = this.catalog.levels.get(this.collectionLevel);
        const mode = settings.selectionMode(this.mod.settings, this.me.job);
        const { metrics, healerSupport, powerMode } = mode;

        if (!limits || !metrics[0] || !this.presets.has(this.currentPreset)) return null;

        const context = {
            size: npc.size,
            species: this.mod.settings.useSpecies ? npc.species : 0,
            useSpecies: this.mod.settings.useSpecies,
            healerSupport,
            criticalChance: mode.criticalChance
        };

        const equipped = this.presets.get(this.currentPreset);

        // Unknown equipped IDs must not be silently removed on a mismatched DC.
        if (Array.from(equipped)
            .some(id => !this.catalog.cards.has(id) || this.registered.get(id) !== this.catalog.cards.get(id)
                .activation))
            return null;

        if (powerMode) {
            if (this.damagePassivesLoading) return null;

            context.damage = damage.profile(this.playerStats, this.damageSkills, mode.profileMetric, this.learnedSkillRanks, mode.criticalChance);
            const sources = this.statSources;

            if (!context.damage || !damage.DAMAGE_STATS.every(key => Number.isFinite(context.damage.stats[key])) || !Number.isFinite(this.playerStats.genericCritical) || !sources?.cards || !this.combinesReady || !sources.combines)
                return null;

            // Estimate frontal hits for lancer and brawler in their tank role.
            const frontal = this.me.job === 1 || this.me.job === 10;

            context.damage.damageBonus = this.damagePassives.reduce((bonus, passive) => {
                if (passive.frontal && !frontal) return bonus;

                if (passive.size !== "all" && passive.size !== "any" && passive.size !== context.size) return bonus;

                if (passive.species && (!context.useSpecies || passive.species !== context.species)) return bonus;

                return Math.fround(bonus + passive.amount);
            }, 0);

            // Rebase against the loadout and procs captured with the stat update.
            // A respawn can arrive between a state change and the next stat packet.
            const oldCards = sources.cards.flatMap(id => this.catalog.cards.get(id)?.passives || []);

            const oldCombines = sources.combines;

            if (sources.procs.some(id => this.catalog.ignoredProcIds.has(id) && !this.catalog.abnormalities.has(id))) return null;

            for (const stat of Object.keys(context.damage.stats)) {
                context.damage.stats[stat] -= staticScore(
                    oldCards,
                    this.catalog,
                    stat,
                    context
                ) + staticScore(
                    oldCombines,
                    this.catalog,
                    stat,
                    context
                );

                for (const id of sources.procs) {
                    for (const effect of this.catalog.abnormalities.get(id)?.effects || []) {
                        if (effect.method === ABNORMALITY_METHOD.ADD_ABSOLUTE && effect.tick === 0 && settings.STATS[stat].types.includes(effect.type)) {
                            context.damage.stats[stat] -= effect.value;
                        }
                    }
                }
            }
        }

        return {
            registered: this.registered,
            equipped,
            activeCombines: this.activeCombines,
            limits,
            mode,
            context,
            manageCombines: this.mod.settings.manageCombines
        };
    }

    schedule() {
        if (!this.selectionPending) return this.scheduleWarmup();

        if (this.destroyed || this.scheduled || this.pending || this.calculating || this.blocked) return;

        if (this.selectionPlan && this.me.status === 1) return;

        const run = () => {
            if (this.scheduled !== run) return;

            this.scheduled = null;
            this.runSelection();
        };

        this.scheduled = run;
        queueMicrotask(run);
    }

    runSelection() {
        this.reconcile().catch(error => {
            this.blocked = true;

            this.message(this.t("selectionStopped", {
                error: error.message
            }));
        });
    }

    async reconcile() {
        if (!this.selectionPending || !this.mod.settings.enabled || this.pending || this.blocked || this.loading || !this.me.alive) return;

        if (!this.selectionPlan) {
            const input = this.preparePlan();

            if (!input) return;

            const task = this.optimizer.run(input);

            this.calculating = task;

            try {
                const result = await task;

                if (this.calculating !== task || !result) return;

                this.selectionPlan = result;
            } catch (error) {
                if (this.calculating !== task) return;

                throw error;
            } finally {
                if (this.calculating === task) this.calculating = null;
            }
        }

        const plan = this.selectionPlan;
        const preset = this.currentPreset;

        if (plan.started) {
            if (!this.cardsReady || !this.combinesReady || this.me.status === 1) return;

            if (plan.preset !== preset || !this.presets.has(preset)) return this.cancelSelection();
        }

        const changes = buildChanges(plan, preset, this.presets.get(preset), this.activeCombines, this.appliedPassiveOrder);
        const needed = changes.operations.length > 0;

        if (!plan.started) this.notifyPlan(plan, needed);

        if (!needed || this.mod.settings.dryRun) {
            this.cancelSelection();
            this.scheduleWarmup();

            return;
        }

        if (this.me.status !== 1) this.sendChanges(plan, changes);
    }

    notifyPlan(plan, needed) {
        const notice = `${this.target.zone}:${this.target.template}:${plan.metrics}:${plan.collectionMetrics}:${plan.deck.ids.slice()
            .sort()}:${plan.combines?.ids.slice()
            .sort()}`;

        if (notice === this.lastNotice) return;

        this.lastNotice = notice;

        if (this.mod.settings.notifications) {
            this.message(
                `${this.mod.settings.dryRun ? this.t("previewPrefix") : ""}${this.describePlan(plan)}${needed && this.me.status === 1 ? this.t("afterCombat") : ""}`
            );
        }
    }

    sendChanges(plan, changes) {
        const batch = {
            plan,
            preset: this.currentPreset,
            orderKey: changes.orderKey,
            remaining: [],
            sending: true
        };

        plan.started = true;
        plan.preset = batch.preset;
        this.pending = batch;
        this.appliedPassiveOrder = null;

        // The entire ordered sequence shares a deadline. Each reply clears only its own operation.
        batch.timer = this.mod.setTimeout(() => {
            if (this.pending !== batch) return;

            this.failBatch(batch, this.t("noAcknowledgement", batch.remaining[0]));
        }, this.mod.settings.acknowledgementTimeout);

        try {
            for (const operation of changes.operations) {
                if (this.pending !== batch) return;

                if (this.selectionPlan !== plan || this.me.status === 1) break;

                const payload = { id: operation.id };

                if (operation.preset !== undefined) payload.preset = operation.preset;

                if (operation.request === "C_MOUNT_CARD") payload.gameId = this.me.gameId;

                batch.remaining.push(operation);
                this.debug(`${operation.request}: ${JSON.stringify(payload, (_, value) => (typeof value === "bigint" ? String(value) : value))}`);

                if (this.mod.send(operation.request, 1, payload) === false) throw new Error(this.t("sendFailed"));
            }
        } catch (error) {
            this.failBatch(batch, this.t("changesStopped", {
                error: error.message
            }));

            return;
        }

        batch.sending = false;
        this.finishBatch(batch);
    }

    acknowledge(name, event) {
        const batch = this.pending;

        if (!batch) return this.schedule();

        const index = batch.remaining.findIndex(operation => operation.reply === name && operation.id === event.id &&
            (operation.preset === undefined || operation.preset === event.preset));

        if (index < 0) return;

        batch.remaining.splice(index, 1);
        this.finishBatch(batch);
    }

    confirmFromSnapshot(kind) {
        const batch = this.pending;

        if (this.cardsReady && this.combinesReady) this.clearSnapshotRetry();

        if (!batch) return this.schedule();

        const cards = kind === "card";
        const active = cards ? this.presets.get(batch.preset) : this.activeCombines;

        if (!active) return;

        batch.remaining = batch.remaining.filter((operation, index, remaining) => {
            if ((operation.preset !== undefined) !== cards || active.has(operation.id) !== operation.add) return true;

            // An unchanged snapshot cannot prove that a passive was removed and installed again.
            return operation.add && remaining.some(other => other.preset === operation.preset && other.id === operation.id && !other.add);
        });
        this.finishBatch(batch);
    }

    finishBatch(batch) {
        if (this.pending !== batch || batch.sending || batch.remaining.length) return;

        const plan = batch.plan;

        if (this.selectionPlan === plan) {
            if (batch.preset !== this.currentPreset || !matches(plan.deck.ids, this.presets.get(batch.preset)) ||
                plan.combines && !matches(plan.combines.ids, this.activeCombines)) {
                this.failBatch(batch, this.t("loadoutMismatch"));

                return;
            }

            this.appliedPassiveOrder = batch.orderKey;
            this.cancelSelection();
        }

        this.mod.clearTimeout(batch.timer);
        this.pending = null;
        this.schedule();
    }

    recoverBatch(batch) {
        this.mod.clearTimeout(batch.timer);
        this.pending = null;
        this.cardsReady = false;
        this.combinesReady = false;
        this.appliedPassiveOrder = null;
        this.requestSnapshots(true);
    }

    failBatch(batch, message) {
        if (this.pending !== batch) return;

        if (this.selectionPlan === batch.plan && this.me.status !== 1) {
            this.blocked = true;
            this.cancelSelection();
            this.message(message);
        }

        this.recoverBatch(batch);
    }

    describePlan(plan) {
        const species = this.target.npc.species;
        const speciesName = this.catalog.speciesNames.get(species) || `speciesId=${species}`;
        const metric = statName(this.language, plan.metrics[0]);
        const format = number => Number(number.toFixed(4));
        let collectionText = this.t("unchanged");

        if (plan.combines) {
            const describe = statKey => {
                const permanent = `${statName(this.language, statKey)}: +${format(plan.combines.permanent[statKey] || 0)}`;
                const temporary = plan.combines.proc[statKey] || 0 ? `; ${this.t("combatProc")}: +${format(plan.combines.proc[statKey])}` : "";

                return `${permanent}${temporary}`;
            };

            collectionText = `${plan.combines.ids.join(", ") || "—"} (${describe(plan.collectionMetrics[0])}`;

            if (plan.collectionMetrics[1]) {
                collectionText += `; ${describe(plan.collectionMetrics[1])}`;
            }

            collectionText += `)${plan.damageMode ? ` ${this.t(plan.healerSupport ? "healerCollectionDamageComparison" : "damageComparison")}` : ""}`;
        }

        const report = this.t("plan", {
            zone: this.target.zone,
            template: this.target.template,
            species: speciesName,
            cards: plan.deck.ids.join(", ") || "—",
            stat: metric,
            value: format(plan.deck.primary),
            collections: collectionText
        });

        const overlap = plan.combines?.conflicts?.length || plan.deck.conflicts?.length;

        return report + (plan.healerSupport ? this.t("healerSupport") + (plan.powerMode ? this.t("healerDamage") : "") : "") + (plan.healerOffense ? this.t("healerCrit") : "") + (overlap ? this.t("replacementEstimate") : "") + (plan.powerMode ? this.t("deckPower", {
            power: format(plan.deck.power),
            gain: plan.damageGain === null ? "—" : format(plan.damageGain * 100),
            criticalChance: format(plan.criticalChance * 100)
        }) + this.t("deckPiercing", {
            stat: statName(this.language, `${plan.damageType}Piercing`),
            value: format(plan.deck.piercing)
        }) + (plan.cardHitDamageGain ? this.t("deckDamageBonus", {
            value: format(plan.cardHitDamageGain * 100)
        }) : "") + this.t("deckReference", { resistance: damage.REFERENCE_RESISTANCE }) : "");
    }

    async preview() {
        const target = this.target;

        try {
            const input = this.preparePlan();

            if (!input) {
                this.message(this.status());

                return;
            }

            const plan = await (this.calculating || this.optimizer.run(input));

            if (plan && this.target === target) this.message(this.describePlan(plan));
        } catch (error) {
            this.message(this.t("selectionStopped", { error: error.message }));
        }
    }

    status() {
        const states = [this.t(this.mod.settings.enabled ? "statusEnabled" : "statusDisabled")];

        if (this.mod.settings.dryRun) {
            states.push(this.t("statusPreview"));
        }

        if (!this.catalog.loaded) {
            states.push(this.t("statusDataCenter"));
        }

        if (!this.cardsReady) {
            states.push(this.t("statusCards"));
        }

        if (this.mod.settings.manageCombines && !this.combinesReady) {
            states.push(this.t("statusCollections"));
        }

        if (this.loading) {
            states.push(this.t("statusLoading"));
        }

        if (this.me.status === 1) {
            states.push(this.t("statusCombat"));
        }

        if (this.blocked) {
            states.push(this.t("statusBlocked"));
        }

        if (this.selectionPlan?.started && !this.pending) states.push(this.t("statusRecovery"));

        if (this.pending) {
            states.push(this.t("statusPending", {
                reply: this.pending.remaining[0]?.reply
            }));
        }

        const { damageMode: needsDamage } = settings.selectionMode(this.mod.settings, this.me.job);

        if (needsDamage && this.learnedSkillRanks === null) {
            states.push(this.t("statusSkills"));
        }

        if (this.selectionPending && this.target && !this.selectionPlan && needsDamage && (!this.playerStats || !this.damageSkills.length || !damage.DAMAGE_STATS.every(key => Number.isFinite(this.playerStats[key])))) {
            states.push(this.t("statusDamageData"));
        }

        states.push(this.target ? this.t("statusTarget", {
            zone: this.target.zone,
            template: this.target.template,
            species: this.target.npc.species
        }) : this.t("statusNoTarget"));

        return states.join("; ");
    }

    updateSettings(value) {
        this.mod.settings = settings.normalize(value);
        this.mod.saveSettings();
        this.blocked = false;
        this.lastNotice = "";

        if (this.gui) {
            this.gui.settings = {
                ...this.mod.settings
            };
        }

        if (!this.mod.settings.enabled || !this.mod.settings.detectOnSpawn) this.clearForecast();

        this.optimizer.cancelWarmup();

        if (this.mod.settings.enabled && !this.dungeon) this.preloadDungeon();

        this.chooseTarget();
        this.requestSelection();
    }

    showGui() {
        this.language = toolboxLanguage();

        if (!global.TeraProxy?.GUIMode) {
            this.message(this.t("guiUnavailable"));

            return;
        }

        if (this.gui) {
            this.gui.destructor();
            this.gui = null;
        }

        if (!this.gui) {
            try {
                const SettingsUI = require("tera-mod-ui").Settings;

                const guiMod = {
                    ...this.mod,
                    info: {
                        ...this.mod.info,
                        options: {
                            ...this.mod.info.options,
                            guiName: NAME
                        }
                    }
                };

                this.gui = new SettingsUI(guiMod, settingsStructure(this.language), {
                    ...this.mod.settings
                }, {
                    width: 760,
                    height: 840,
                    resizable: true
                });

                this.gui.on("update", value => this.updateSettings(value));
            } catch (error) {
                this.message(this.t("guiError", {
                    error: error.message
                }));

                return;
            }
        }

        this.gui.show();
    }

    t(key, values) {
        return text(this.language, key, values);
    }

    message(messageText) {
        if (!this.destroyed) {
            this.mod.command.message(`[${NAME}] ${messageText}`);
        }
    }

    debug(messageText) {
        if (this.mod.settings.debug && !this.destroyed) {
            this.mod.log(messageText);
        }
    }

    cancelTimers() {
        this.scheduled = null;
        this.clearSnapshotRetry();
        this.clearForecast();

        if (this.pending) {
            this.mod.clearTimeout(this.pending.timer);
        }

        this.pending = null;
    }

    saveState() {
        const state = {};

        for (const key of [
            "me",
            "continent",
            "loading",
            "lifeEpoch",
            "revivalPending",
            "registered",
            "presets",
            "currentPreset",
            "collectionLevel",
            "activeCombines",
            "cardsReady",
            "combinesReady",
            "mobs",
            "goneMobs",
            "target",
            "selectionPending",
            "playerStats",
            "statSources",
            "damageSkills",
            "learnedSkillRanks",
            "learnedPassives",
            "equipment",
            "damagePassives",
            "activeProcBuffs"
        ]) {
            state[key] = this[key];
        }

        state.blocked = Boolean(this.pending) || this.blocked;

        if (this.forecast && state.target === this.forecast) {
            state.target = null;
            state.selectionPending = false;
        }

        state.collectionEffectRevision = this.catalog.collectionEffectRevision;
        state.npcClassificationRevision = this.catalog.npcClassificationRevision;

        return state;
    }

    loadState(state) {
        if (!state) return;

        for (const key of [
            "me",
            "continent",
            "loading",
            "lifeEpoch",
            "revivalPending",
            "registered",
            "presets",
            "currentPreset",
            "collectionLevel",
            "activeCombines",
            "cardsReady",
            "combinesReady",
            "mobs",
            "goneMobs",
            "target",
            "blocked",
            "selectionPending",
            "playerStats",
            "statSources",
            "damageSkills",
            "learnedSkillRanks",
            "learnedPassives",
            "equipment",
            "damagePassives",
            "activeProcBuffs"
        ]) {
            if (state[key] !== undefined) {
                this[key] = state[key];
            }
        }

        this.loadDamagePassives();

        if (this.playerStats && !this.statSources) {
            this.statSources = {
                procs: [...this.activeProcBuffs]
            };
        }

        this.captureStatLoadout();

        if (this.blocked) {
            this.requestSnapshots();
        }

        const catalogChanged = state.collectionEffectRevision !== this.catalog.collectionEffectRevision;

        if (catalogChanged) {
            this.damageSkills = [];
            this.loadDamageSkills();
        }

        if (catalogChanged || state.npcClassificationRevision !== this.catalog.npcClassificationRevision) {
            for (const mob of this.mobs.values()) {
                mob.npc = null;
            }
        } else if (this.target && !this.isEligible(this.target)) {
            this.chooseTarget();
        }

        this.schedule();
    }

    destructor() {
        this.destroyed = true;
        this.cancelSelection();
        this.optimizer.reset();
        this.epoch++;
        this.cancelTimers();

        if (this.gui) {
            this.gui.destructor();
        }

        for (const hook of this.hooks) {
            this.mod.unhook(hook);
        }

        this.mod.command.remove(COMMANDS);
    }
}

module.exports = {
    ClientMod,
    NetworkMod
};
