"use strict";

const { text } = require("./i18n");

const npcTypes = require("./npc");

const { METHOD, TYPES } = require("./passivity");

function nodes(value) {
    if (Array.isArray(value)) return value;

    return value ? [value] : [];
}

function attrs(node) {
    return node.attributes || {};
}

function children(node, name) {
    return (node.children || []).filter(child => child.name === name);
}

function numbers(value) {
    return String(value || "").split(",").map(Number).filter(amount => Number.isInteger(amount) && amount > 0);
}

function passiveCooldown(attributes) {
    const cooldown = Number(attributes.passivityCoolTime ?? NaN);

    if (Number.isFinite(cooldown) && cooldown >= 0) return cooldown;

    // The client can expose the cooldown only in the internal passive name.
    const seconds = String(attributes.name || "").match(/쿨타임\s*(\d+)\s*초/u);

    return seconds ? Number(seconds[1]) * 1000 : null;
}

class Catalog {
    constructor(query, translate = (key, values) => text("en", key, values)) {
        this.query = query;
        this.t = translate;
        this.cards = new Map();
        this.passives = new Map();
        this.levels = new Map();
        this.combines = new Map();
        this.bosses = new Set();
        this.speciesNames = new Map();
        this.npcZones = new Map();
        this.dungeons = new Map();
        this.npcClassificationRevision = npcTypes.REVISION;
        this.abnormalities = new Map();
        this.ignoredProcIds = new Set();
        this.collectionEffectRevision = 4;
        this.skillProfiles = new Map();
        this.loaded = false;
        this.promise = null;
    }

    load() {
        if (this.loaded) return Promise.resolve(this);

        if (!this.promise) {
            this.promise = this._load().catch(error => {
                this.promise = null;

                throw error;
            });
        }

        return this.promise;
    }

    async _load() {
        // Same queryData API and attribute filtering as tera-core.datacenter.
        const tasks = [
            [
                "/CardTemplateData/CardTemplate",
                [],
                true,
                true,
                [
                    "id",
                    "category",
                    "property",
                    "level",
                    "cost",
                    "needAmountForActivation"
                ]
            ],
            [
                "/CollectionBook/BookTypeList@type=?/BookLevelData/LevelData",
                ["card"],
                true,
                false,
                [
                    "level",
                    "maxCost",
                    "equipableCardAmount",
                    "duplicateEquipableCardPropertyAmount",
                    "combineListSelectAmount"
                ]
            ],
            [
                "/CardCombineList/CombineList",
                [],
                true,
                true,
                ["id", "cardCategory", "allCardMinLevel"]
            ]
        ];

        // Keep client requests sequential; older interfaces serialize DC queries.
        const result = [];

        for (const task of tasks) {
            result.push(nodes(await this.query(...task)));
        }

        const passiveIds = new Set();

        for (const node of result[0]) {
            for (const parent of children(node, "CardPassive")) {
                for (const child of children(parent, "Passivity")) {
                    passiveIds.add(Number(attrs(child).id));
                }
            }
        }

        for (const node of result[2]) {
            for (const child of node.children || []) {
                if (["BasePassivity", "BonusPassivity"].includes(child.name)) {
                    passiveIds.add(Number(attrs(child).id));
                }
            }
        }

        const ids = Array.from(passiveIds);
        const passives = [];

        for (let i = 0; i < ids.length; i += 400) {
            passives.push(...nodes(await this.query(
                "/Passivity/Passive@id=?",
                [ids.slice(i, i + 400)],
                true,
                false,
                [
                    "id",
                    "kind",
                    "method",
                    "type",
                    "value",
                    "condition",
                    "conditionValue",
                    "targetSpeciesId",
                    "mobSize",
                    "prob",
                    "passivityCoolTime",
                    "name"
                ]
            )));
        }

        this.importData(result[0], passives, result[1], result[2]);

        const procIds = Array.from(new Set(
            Array.from(this.passives.values())
                .filter(passive => passive.type === TYPES.CRITICAL_HIT && passive.method === METHOD.SET_PERCENT && passive.prob > 0)
                .map(passive => passive.value)
        ));

        const effectIds = Array.from(new Set([...procIds, ...this.ignoredProcIds]));

        if (effectIds.length) {
            // Read kill/resurrection buffs too so an already-active one can be removed from live stats without valuing it as a proposed proc.
            this.importAbnormalities(nodes(
                await this.query(
                    "/Abnormality/Abnormal@id=?",
                    [effectIds],
                    true,
                    true,
                    [
                        "id",
                        "kind",
                        "level",
                        "time",
                        "type",
                        "method",
                        "value",
                        "tickInterval"
                    ]
                )
            ));

            if (procIds.some(id => !this.abnormalities.has(id))) throw new Error(this.t("missingProcData"));
        }

        if (!this.cards.size || !this.levels.size || !this.passives.size) throw new Error(this.t("missingCardData"));

        if (ids.some(id => !this.passives.has(id))) throw new Error(this.t("missingPassives"));

        for (const card of this.cards.values()) {
            if (![card.id, card.category, card.property, card.activation].every(value => Number.isInteger(value) && value > 0) || !Number.isInteger(card.cost) || card.cost < 0 || !Number.isInteger(card.level) || card.level < 0) {
                throw new Error(this.t("invalidCard", {
                    id: card.id
                }));
            }
        }

        for (const limits of this.levels.values()) {
            if (![limits.slots, limits.cost, limits.duplicates].every(value => Number.isInteger(value) && value > 0) || !Number.isInteger(limits.combines) || limits.combines < 0)
                throw new Error(this.t("invalidLimits"));
        }

        for (const [query, destination, key, value] of [
            ["/BossGage/BossList/Boss", this.bosses, null, null],
            ["/StrSheet_Species/String", this.speciesNames, "id", "name"]
        ]) {
            try {
                for (const node of nodes(await this.query(query, [], true, false))) {
                    const a = attrs(node);

                    if (destination instanceof Set) {
                        destination.add(`${Number(a.huntingZoneId)}:${Number(a.templateId)}`);
                    } else {
                        destination.set(Number(a[key]), String(a[value] || a[key]));
                    }
                }
            } catch (_) {}
        }

        this.loaded = true;

        return this;
    }

    importAbnormalities(abnormalNodes) {
        this.abnormalities.clear();

        for (const node of abnormalNodes) {
            const a = attrs(node);

            this.abnormalities.set(Number(a.id), {
                id: Number(a.id),
                kind: Number(a.kind),
                level: Number(a.level),
                time: Number(a.time),
                effects: children(node, "AbnormalityEffect").map(child => {
                    const effect = attrs(child);

                    return {
                        type: Number(effect.type),
                        method: Number(effect.method),
                        value: Number(effect.value),
                        tick: Number(effect.tickInterval || 0)
                    };
                })
            });
        }
    }

    damageSkills(templateId) {
        if (!this.skillProfiles.has(templateId)) {
            const promise = this.query(
                "/SkillData@huntingZoneId=?/Skill@templateId=?",
                [0, templateId],
                true,
                false,
                [
                    "id",
                    "skillDamageType",
                    "physicalFactor",
                    "magicalFactor",
                    "totalAtk"
                ]
            ).then(result => nodes(result).map(node => ({
                id: Number(attrs(node).id),
                type: String(attrs(node).skillDamageType || "").toLowerCase(),
                physical: Number(attrs(node).physicalFactor ?? 1),
                magical: Number(attrs(node).magicalFactor ?? 1),
                basePower: Number(attrs(node).totalAtk ?? 0)
            }))).catch(error => {
                this.skillProfiles.delete(templateId);

                throw error;
            });

            this.skillProfiles.set(templateId, promise);
        }

        return this.skillProfiles.get(templateId);
    }

    async damagePassives(equipment, learned) {
        if (!this.query) return [];

        const itemIds = [...new Set(equipment.flatMap(item => [item.id, ...(item.crystals || [])]))];
        const items = itemIds.length ? nodes(await this.query(
            "/ItemData/Item@id=?",
            [itemIds],
            true,
            false,
            ["id", "linkPassivityId"]
        )) : [];
        const linked = new Map(items.map(item => [
            Number(attrs(item).id),
            String(attrs(item).linkPassivityId || "").split(";").map(Number).filter(id => id > 0)
        ]));
        const optionIds = [...new Set(equipment.flatMap(item => item.passives))];
        const components = new Map();

        for (let i = 0; i < optionIds.length; i += 400) {
            const result = await this.query(
                "/RandomEquipmentPassivity/Group/Passive@id=?",
                [optionIds.slice(i, i + 400)],
                true,
                false,
                ["id", "subPassive"]
            );

            for (const node of nodes(result)) {
                const a = attrs(node);

                if (a.subPassive) components.set(Number(a.id), numbers(a.subPassive));
            }
        }

        const itemPassives = equipment.flatMap(item => [
            ...new Set([
                ...(linked.get(item.id) || []),
                ...item.passives,
                ...item.passives.flatMap(id => components.get(id) || [])
            ]),
            ...(item.crystals || []).flatMap(id => linked.get(id) || [])
        ]);
        const sources = [...itemPassives, ...learned];

        if (!sources.length) return [];

        const attributes = ["id", "kind", "method", "type", "value", "condition", "conditionValue", "conditionCategory", "targetSpeciesId", "mobSize", "prob"];
        const ids = [...new Set(sources)];
        const passives = new Map();

        for (let i = 0; i < ids.length; i += 400) {
            const result = await this.query("/Passivity/Passive@id=?", [ids.slice(i, i + 400)], true, false, attributes);

            for (const node of nodes(result)) {
                const a = attrs(node);

                if (Number(a.type) !== TYPES.DAMAGE || Number(a.method) !== METHOD.ADD_PERCENT || Number(a.kind || 0) !== 0 || Number(a.prob ?? 1) !== 1) continue;

                const condition = Number(a.condition || 0);
                const conditionValue = Number(a.conditionValue || 0);
                const frontal = condition === 24 && conditionValue === 1;
                const onHit = condition === 25 && [0, 3].includes(conditionValue);

                if ((!frontal && !onHit && (condition !== 0 || conditionValue !== 0)) || Number(a.conditionCategory || 0) !== 0) continue;

                const value = Number(a.value);
                const size = String(a.mobSize || "all").toLowerCase();

                if (Number.isFinite(value) && size !== "player") {
                    passives.set(Number(a.id), {
                        amount: Math.fround(value) - 1,
                        species: Number(a.targetSpeciesId || 0),
                        size,
                        frontal
                    });
                }
            }
        }

        return sources.map(id => passives.get(id)).filter(Boolean);
    }

    importData(cardNodes, passiveNodes, levelNodes, combineNodes) {
        this.cards.clear();
        this.passives.clear();
        this.levels.clear();
        this.combines.clear();

        for (const node of cardNodes) {
            const a = attrs(node);

            this.cards.set(Number(a.id), {
                id: Number(a.id),
                category: Number(a.category),
                property: Number(a.property),
                level: Number(a.level),
                cost: Number(a.cost),
                activation: Number(a.needAmountForActivation),
                passives: children(
                    node,
                    "CardPassive"
                )
                    .flatMap(parent => children(
                        parent,
                        "Passivity"
                    )
                        .map(child => Number(attrs(child)
                            .id)))
            });
        }

        for (const node of passiveNodes) {
            const a = attrs(node);

            this.passives.set(Number(a.id), {
                id: Number(a.id),
                kind: Number(a.kind || 0),
                method: Number(a.method),

                // Normalize this collection trigger to the on-kill event.
                type: Number(a.type) === TYPES.CLIENT_COLLECTION_TRIGGER ? TYPES.AFTER_DEFEATING_AN_ENEMY : Number(a.type),
                value: Number(a.value),
                condition: Number(a.condition || 0),
                conditionValue: Number(a.conditionValue || 0),
                species: Number(a.targetSpeciesId || 0),
                mobSize: String(a.mobSize || "all").toLowerCase(),
                prob: Number(a.prob ?? 1),
                cooldown: passiveCooldown(a)
            });
        }

        this.ignoredProcIds = new Set(Array.from(this.passives.values())
            .filter(passive => [TYPES.AFTER_DEFEATING_AN_ENEMY, TYPES.AFTER_A_RESURRECTION].includes(passive.type) && passive.prob > 0)
            .map(passive => passive.value));

        for (const node of levelNodes) {
            const a = attrs(node);

            this.levels.set(Number(a.level), {
                slots: Number(a.equipableCardAmount),
                cost: Number(a.maxCost),
                duplicates: Number(a.duplicateEquipableCardPropertyAmount),
                combines: Number(a.combineListSelectAmount)
            });
        }

        for (const node of combineNodes) {
            const a = attrs(node);

            this.combines.set(Number(a.id), {
                id: Number(a.id),
                categories: numbers(a.cardCategory),
                passives: (node.children || []).filter(child => ["BasePassivity", "BonusPassivity"].includes(child.name)).map(child => ({
                    id: Number(attrs(child).id),
                    minLevel: Number(attrs(child).allCardMinLevel || 0)
                }))
            });
        }
    }

    async npc(zoneId, templateId, confirmedBoss = false) {
        const zone = Number(zoneId);
        const id = Number(templateId);

        if (confirmedBoss) this.bosses.add(`${zone}:${id}`);

        const templates = await this.zoneTemplates(zone);
        const npc = templates.get(id);

        if (confirmedBoss && npc?.isBam) {
            npc.isBoss = true;
            npc.isBam = false;
        }

        return npc || null;
    }

    async preloadDungeon(continent) {
        if (!this.query || !Number.isInteger(continent) || continent <= 0) return;

        if (!this.dungeons.has(continent)) {
            const request = this.query("/ContinentData/Continent@id=?", [continent], true, true, ["id", "channelType"])
                .then(result => nodes(result)
                    .filter(node => Number(attrs(node).id) === continent && String(attrs(node).channelType).toLowerCase() === "dungeon")
                    .flatMap(node => children(node, "HuntingZone").map(child => Number(attrs(child).id)))
                    .filter(id => Number.isInteger(id) && id > 0))
                .catch(error => {
                    this.dungeons.delete(continent);

                    throw error;
                });

            this.dungeons.set(continent, request);
        }

        const zones = await this.dungeons.get(continent);
        const dungeon = new Map();

        for (const zone of new Set(zones)) {
            dungeon.set(zone, await this.zoneTemplates(zone));
        }

        return dungeon;
    }

    zoneTemplates(zone) {
        if (!this.npcZones.has(zone)) {
            const promise = this._loadZone(zone).catch(error => {
                if (this.npcZones.get(zone) === promise) this.npcZones.delete(zone);

                throw error;
            });

            this.npcZones.set(zone, promise);

            if (this.npcZones.size > 8) {
                this.npcZones.delete(this.npcZones.keys().next().value);
            }
        }

        return this.npcZones.get(zone);
    }

    async _loadZone(zone) {
        const filter = [
            "id",
            "speciesId",
            "size",
            "elite",
            "cameraPenetratable",
            "parentId",
            "basicActionId",
            "showAggroTarget",
            "invincible",
            "resourceSize",
            "resourceType",
            "showTargetInfo",
            "race",
            "villager",
            "isServant",
            "isObjectNpc",
            "isVehicleEx",
            "isHomunculus",
            "isSpirit"
        ];

        const templates = new Map();
        const variants = new Map();
        const result = await this.query("/NpcData@huntingZoneId=?/Template@showAggroTarget=?", [zone, true], true, false, filter);

        for (const node of nodes(result)) {
            const a = attrs(node);

            variants.set(Number(a.id), a);
        }

        const attributes = Array.from(variants.values());

        for (const a of attributes) {
            const id = Number(a.id);
            const type = npcTypes.classify(a, this.bosses.has(`${zone}:${id}`), attributes);

            if (type) {
                templates.set(id, {
                    ...type,
                    species: Number(a.speciesId || 0)
                });
            }
        }

        return templates;
    }

}

module.exports = {
    Catalog,
    nodes
};
