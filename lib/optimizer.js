"use strict";

const { Worker } = require("worker_threads");

function cacheKeys(input) {
    const { registered, equipped, activeCombines, ...profile } = input;
    const base = JSON.stringify([profile, [...registered]]);
    const active = [...activeCombines];

    return (cards = equipped, collections = active) => base + JSON.stringify([[...cards].sort(), [...collections].sort()]);
}

class Optimizer {
    constructor(catalog) {
        this.catalog = catalog;
        this.cache = new Map();
        this.worker = null;
        this.job = null;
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

            while (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value);

            job.resolve(plan);
        });

        worker.on("error", error => {
            if (worker === this.worker) this.stop(error);
        });

        worker.on("exit", code => {
            if (worker === this.worker) this.stop(new Error(`Worker exited (${code})`));
        });
    }

    async run(input) {
        const keys = cacheKeys(input);
        const key = keys();

        if (this.job && this.job.key !== key) this.stop();

        let plan = this.cache.get(key);

        if (!plan) {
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

            plan = await this.job.promise;
        }

        // The application queue keeps mutable ordering state on its own copy.
        return plan ? { ...plan } : null;
    }

    stop(error = null) {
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
        this.cache.clear();
    }
}

module.exports = { Optimizer };
