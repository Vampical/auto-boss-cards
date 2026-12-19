"use strict";

const { Worker } = require("worker_threads");

// Subtracting equipped bonuses from float32 crit power can leave a rounding residue.
function profileKey(key, value) {
    if ((key === "physicalCritPower" || key === "magicalCritPower") && typeof value === "number") {
        return Math.round(value * 1e6) / 1e6;
    }

    return value;
}

function cacheKeys(input) {
    const { registered, equipped, activeCombines, ...profile } = input;
    const base = JSON.stringify(profile, profileKey) + JSON.stringify([...registered].sort(([a], [b]) => a - b));
    const active = [...activeCombines];

    return (cards = equipped, collections = active) => base + JSON.stringify([[...cards].sort(), [...collections].sort()]);
}

class Optimizer {
    constructor(catalog) {
        this.catalog = catalog;
        this.cache = new Map();
        this.worker = null;
        this.job = null;
        this.warmup = null;
        this.prepared = null;
    }

    start() {
        const { cards, passives, combines, abnormalities } = this.catalog;
        const worker = new Worker(require.resolve("./worker"), {
            workerData: {
                type: "auto-boss-cards",
                catalog: {
                    cards,
                    passives,
                    combines,
                    abnormalities
                }
            }
        });

        this.worker = worker;

        worker.on("message", ({ plan, error }) => {
            if (worker !== this.worker || !this.job) return;

            const job = this.job;

            this.job = null;

            if (error) {
                job.reject(new Error(error));

                return;
            }

            this.cache.set(job.key, plan);

            // Once equipped, the winner also wins the preference for retained cards.
            this.cache.set(job.keys(plan.deck.ids, plan.combines?.ids), plan);

            while (this.cache.size > 128) {
                this.cache.delete(this.cache.keys().next().value);
                this.prepared = null;
            }

            job.resolve(plan);
        });

        worker.on("error", error => {
            if (worker === this.worker) this.stop(error);
        });

        worker.on("exit", code => {
            if (worker === this.worker) this.stop(new Error(`Worker exited (${code})`));
        });
    }

    async run(input, background = false) {
        const keys = cacheKeys(input);
        const key = keys();
        const cached = this.cache.get(key);

        if (cached) {
            this.cache.delete(key);
            this.cache.set(key, cached);

            return { ...cached };
        }

        if (this.job && this.job.key !== key) {
            if (background) return null;

            this.stop();
        }

        if (!this.worker) this.start();

        if (!this.job) {
            const job = {
                key,
                keys
            };

            job.promise = new Promise((resolve, reject) => {
                job.resolve = resolve;
                job.reject = reject;
            });

            this.worker.postMessage(input);
            this.job = job;
        }

        const plan = await this.job.promise;

        return plan ? { ...plan } : null;
    }

    async warm(inputs, floors) {
        const first = inputs.values().next().value;
        const signature = cacheKeys(first)() + JSON.stringify([[...inputs.values()].map(input => input.context), floors], profileKey);

        if (this.warmup?.signature === signature || this.prepared === signature) return;

        const task = { signature };

        this.warmup = task;

        try {
            if (this.job) await this.job.promise;

            let equipped = first.equipped;
            let activeCombines = first.activeCombines;

            // A floor can start with the previous floor's winning set.
            for (const key of floors) {
                if (this.warmup !== task) return;

                const plan = await this.run({
                    ...inputs.get(key),
                    equipped,
                    activeCombines
                }, true);

                if (!plan) return;

                equipped = new Set(plan.deck.ids);

                if (plan.combines) activeCombines = new Set(plan.combines.ids);
            }

            for (const input of inputs.values()) {
                if (this.warmup !== task || !await this.run(input, true)) return;
            }

            if (this.warmup === task) this.prepared = signature;
        } finally {
            if (this.warmup === task) this.warmup = null;
        }
    }

    cancelWarmup() {
        this.warmup = null;
    }

    stop(error = null) {
        this.cancelWarmup();

        if (this.job) {
            if (error) this.job.reject(error);
            else this.job.resolve(null);
        }

        this.job = null;
        this.worker?.terminate();
        this.worker = null;
    }

    reset() {
        this.stop();
        this.prepared = null;
        this.cache.clear();
    }
}

module.exports = { Optimizer };
