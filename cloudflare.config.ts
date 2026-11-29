import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  accountId: "ae931e241550e8326149eeda10ada60d",
  worker: {
    name: "skogmail",
    compatibilityDate: "2026-10-01",
    entrypoint: "./src/index.ts",
    workersDev: false,
    domains: ["mail.skogai.se"],
    observability: {
      enabled: true,
      issues: {
        enabled: true,
      },
    },
    env: {
      DB: bindings.d1({
        id: "31aad04f-91ce-4a61-a80a-2227a7071d24",
        name: "aliasflare",
      }),
      EMAIL: bindings.sendEmail({}),
      DOMAIN: bindings.secret(),
      DESTINATION: bindings.secret(),
      RESEND_API_KEY: bindings.secret(),
      AUTO_CREATE: bindings.text("true"),
      FORWARD_MODE: bindings.text("rewrite"),
      BLOCK_TRACKERS: bindings.text("true"),
      CODE_IN_SUBJECT: bindings.text("true"),
      BANNER: bindings.text("true"),
      ACCESS_TEAM_DOMAIN: bindings.text("skogai.cloudflareaccess.com"),
      ACCESS_AUD: bindings.text("0b27a4c3e0ebd089ff9aac2b168b74a628d5f41e0307ecbbf7ff93fa5fc6f05f"),
      ACCESS_MODE: bindings.text("enforce"),
    },
  },
});
