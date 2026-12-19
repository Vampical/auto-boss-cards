"use strict";

const { parentPort, workerData } = require("worker_threads");
const { planDeck, planDamageDeck, planCombines, planLoadout } = require("./planner");
const { mergeEffects } = require("./effects");
const damage = require("./damage");

function calculate(catalog, input) {
    const { registered, equipped, activeCombines, limits, mode, manageCombines } = input;
    const { metrics, collectionMetrics, healerSupport, healerOffense, healerCrit, powerMode, damageMode } = mode;
    const context = { ...input.context };

    if (!manageCombines) {
        const fixed = planCombines(catalog, registered, activeCombines, limits.combines, collectionMetrics, context, true);

        context.fixedEffects = mergeEffects(fixed.effects, {
            additive: fixed.scoredProc,
            replacement: {}
        });
    }

    let deck = null;
    let combines = null;
    let applicationOrder = [];

    if (manageCombines) {
        ({ deck, combines, applicationOrder = [] } = planLoadout(catalog, registered, equipped, activeCombines, limits, metrics, collectionMetrics, {
            ...context,
            controlPassiveOrder: true,
            optimizeDamage: powerMode,
            collectionAuto: mode.collectionAuto
        }));
    } else {
        deck = powerMode ? planDamageDeck(catalog, registered, equipped, limits, metrics, context) : planDeck(catalog, registered, equipped, limits, metrics, context);
    }

    let damageGain = null;
    let cardHitDamageGain = 0;

    if (context.damage) {
        const baseline = damage.damageValue(context.damage);
        const total = combines ? damage.damageValue(context.damage, combines.bonuses) : deck.damageScore;

        if (baseline > 0 && Number.isFinite(total)) damageGain = total / baseline - 1;

        if (deck.damageBonus) {
            const totalHitBonus = combines ? combines.bonuses.damageBonus || 0 : deck.damageBonus + (context.fixedEffects?.additive.damageBonus || 0);
            const withoutCards = (context.damage.damageBonus || 0) + totalHitBonus - deck.damageBonus;
            const hitBase = damage.hitMultiplier(withoutCards);

            if (hitBase > 0) cardHitDamageGain = damage.hitMultiplier(withoutCards + deck.damageBonus) / hitBase - 1;
        }
    }

    return {
        deck,
        combines,
        applicationOrder,
        metrics,
        collectionMetrics,
        limits,
        damageMode,
        powerMode,
        damageGain,
        cardHitDamageGain,
        damageType: context.damage?.type,
        criticalChance: context.damage?.criticalChance,
        healerSupport,
        healerOffense,
        healerCrit
    };
}

if (parentPort && workerData?.type === "auto-boss-cards") {
    parentPort.on("message", input => {
        try {
            parentPort.postMessage({ plan: calculate(workerData.catalog, input) });
        } catch (error) {
            parentPort.postMessage({ error: error.message || String(error) });
        }
    });
}

module.exports = { calculate };
