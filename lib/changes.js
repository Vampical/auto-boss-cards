"use strict";

function buildChanges(plan, preset, equipped, active, appliedOrder) {
    const cards = new Set(equipped);
    const collections = new Set(active);
    const wanted = new Set(plan.deck.ids);
    const combines = plan.combines ? new Set(plan.combines.ids) : null;
    const order = plan.applicationOrder || [];
    const orderKey = order.length ? JSON.stringify([preset, [...wanted].sort(), [...combines].sort(), order]) : null;
    const operations = [];

    function change(kind, id, add) {
        const card = kind === "card";
        const current = card ? cards : collections;

        if (current.has(id) === add) return;

        if (add) current.add(id);
        else current.delete(id);

        const mount = add ? "MOUNT_CARD" : "UNMOUNT_CARD";
        const toggle = add ? "ACTIVATE_CARD_COMBINE_LIST" : "DEACTIVATE_CARD_COMBINE_LIST";
        const action = card ? mount : toggle;

        operations.push({
            request: `C_${action}`,
            reply: `S_${action}`,
            preset: card ? preset : undefined,
            id,
            add
        });
    }

    // Only the projected sets change here. Live slots are updated by replies.
    if (orderKey && appliedOrder !== orderKey) {
        for (const kind of ["card", "collection"]) {
            for (const item of order) {
                if (item.kind === kind) change(kind, item.id, false);
            }
        }
    }

    for (const id of cards) {
        if (!wanted.has(id)) change("card", id, false);
    }

    if (combines) {
        for (const id of collections) {
            if (!combines.has(id)) change("collection", id, false);
        }
    }

    for (const item of order) change(item.kind, item.id, true);

    for (const id of wanted) change("card", id, true);

    if (combines) {
        for (const id of combines) change("collection", id, true);
    }

    return {
        operations,
        orderKey
    };
}

function matches(ids, active) {
    return active?.size === ids.length && ids.every(id => active.has(id));
}

module.exports = {
    buildChanges,
    matches
};
