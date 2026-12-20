import { bindings, defineConfig, triggers } from "cf/config";

export default defineConfig({
	worker: {
		name: "brandmap",
		compatibilityDate: "2026-10-19",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "./worker/index.ts",
		workersDev: false,
		observability: {
			enabled: false,
			headSamplingRate: 1,
			logs: {
				enabled: true,
				headSamplingRate: 1,
				persist: true,
				invocationLogs: true,
			},
			traces: {
				enabled: false,
				persist: true,
				headSamplingRate: 1,
			},
		},
		triggers: [
			triggers.scheduled({
				schedule: "0 2 * * 1",
			}),
			triggers.scheduled({
				schedule: "0 4 * * *",
			}),
			triggers.queue({
				maxBatchSize: 1,
				maxBatchTimeout: 1,
				maxConcurrency: 1,
				maxRetries: 3,
				name: "brandmap-scrapes",
			}),
		],
		env: {
			ENVIRONMENT: bindings.text("production"),
			CF_ACCESS_TEAM_DOMAIN: bindings.text("otorosystems.cloudflareaccess.com"),
			CF_ACCESS_AUD: bindings.text("8407e3e1c1d076d6d4a7c396fecf2605ed4ed230fdd113beac2fbdc21d4aad49"),
			AI_GATEWAY_ID: bindings.text("default"),
			WORKERS_AI_DAILY_NEURONS: bindings.text("9500"),
			BRAVE_MONTHLY_SEARCHES: bindings.text("950"),
			BRAVE_TASK_SEARCHES: bindings.text("websites:600,enrich_brands:350"),
			BRAND_RESEARCH_DAILY: bindings.text("10"),
			DB: bindings.d1({
				name: "brandmap",
				id: "ad9f93ea-bad4-4b2e-8caf-14d4f31e4fc6",
			}),
			SCRAPE_QUEUE: bindings.queue({
				name: "brandmap-scrapes",
			}),
			AI: bindings.ai({}),
		},
	},
});
