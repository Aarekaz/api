import { Hono } from "hono";
import type { Env } from "./types/env";
import { nowIso } from "./utils/date";
import { requireAuth } from "./middleware/auth";
import { requestLogger } from "./middleware/request-logger";
import { bodyEtag } from "./middleware/body-etag";
import { getOpenApiDocument } from "./schemas/openapi";
import { getSwaggerUiHtml } from "./utils/swagger";
import { handleScheduled } from "./scheduled";
import { reportAniListError, syncAniList } from "./services/anilist";
import aniListRoute from "./routes/anilist";
import { runArticleChecks } from "./services/links/checks";
import { syncMusicPlays } from "./services/spotify/history";
import { handleWhoopQueue } from "./services/whoop/sync";
import type { WhoopQueueMessage } from "./types/whoop";

// Import route modules
import healthRoute from "./routes/health";
import profileRoute from "./routes/profile";
import nowRoute from "./routes/now";
import settingsRoute from "./routes/settings";
import projectsRoute from "./routes/projects";
import postsRoute from "./routes/posts";
import usesRoute from "./routes/uses";
import shelfRoute from "./routes/shelf";
import experienceRoute from "./routes/experience";
import educationRoute from "./routes/education";
import skillsRoute from "./routes/skills";
import photosRoute from "./routes/photos";
import blogImagesRoute from "./routes/blog-images";
import projectMediaRoute from "./routes/project-media";
import statusRoute from "./routes/status";
import wakatimeRoute from "./routes/wakatime";
import githubRoute from "./routes/github";
import wrappedRoute from "./routes/wrapped";
import wrappedSummaryRoute from "./routes/wrapped-summary";
import trafficRoute from "./routes/traffic";
import refreshRoute from "./routes/refresh";
import exportRoute from "./routes/export";
import healthDataRoute from "./routes/health-data";
import locationRoute from "./routes/location";
import mediaRoute from "./routes/media";
import watchRoute from "./routes/watch";
import financeRoute from "./routes/finance";
import crowdRoute from "./routes/crowd";
import whoopIntegrationRoute from "./routes/whoop-integration";
import whoopHealthRoute from "./routes/whoop-health";
import spotifyIntegrationRoute from "./routes/spotify-integration";
import musicRoute from "./routes/music";
import vaultRoute from "./routes/vault";
import appAuthRoute, { signOutRoute } from "./routes/app-auth";
import clientTokensRoute from "./routes/client-tokens";
import adminRoute from "./routes/admin";
import { maybeRunD1Backup } from "./services/d1-backup";
import documentsRoute, { searchRoute, captureRoute } from "./routes/documents";
import syncStatusRoute from "./routes/sync-status";
import linksRoute from "./routes/links";
import journalRoute from "./routes/journal";
import highlightsRoute from "./routes/highlights";
import booksRoute from "./routes/books";
import visitsRoute from "./routes/visits";
import historyRoute from "./routes/history";
import practiceRoute from "./routes/practice";
import intelligenceRoute from "./routes/intelligence";
import { refreshInvitations } from "./services/brief-language";
import { syncSemanticIndex } from "./services/semantic-index";
import { maybeRunSpecialists } from "./services/specialists";
import discoverRoute from "./routes/discover";
import { refreshDiscover } from "./services/discover/sources";
import continuityRoute from "./routes/continuity";
import trainingRoute from "./routes/training";
import recipesRoute from "./routes/recipes";
import sectionsRoute from "./routes/sections";
import siteRoute from "./routes/site";
import siteReadingRoute from "./routes/site-reading";
import featuredRoute from "./routes/featured";
import { maybeRunVaultBackup } from "./services/backup";
import { isOAuthSweepTick, pruneOAuthStates } from "./services/oauth-states";
import { siteRefresh } from "./middleware/site-refresh";

const app = new Hono<{ Bindings: Env }>();

// Global middleware (applied to all routes)
app.use("*", requestLogger);
// No global error middleware: Hono catches a thrown error where it's thrown and
// answers with its own handler (a text 500), which is what clients have always
// had. App routes turn errors into the one JSON shape themselves (lib/http.ts).

// CORS for presigned upload — middleware adds headers to ALL responses on this path
const PRESIGNED_UPLOAD_PATHS = [
  "/v1/photos/upload-presigned",
  "/v1/blog-images/upload-presigned",
  "/v1/project-media/upload-presigned",
];
for (const path of PRESIGNED_UPLOAD_PATHS) {
  app.use(path, async (c, next) => {
    // Handle preflight
    if (c.req.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "PUT, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, X-Upload-Token",
          "Access-Control-Max-Age": "600",
        },
      });
    }

    // Run the handler, then add CORS headers to whatever it returns
    await next();
    c.res.headers.set("Access-Control-Allow-Origin", "*");
  });
}

// CORS for the public crowd endpoint — the living-world site (aarekaz.me) reads
// and records visits from the browser, cross-origin.
app.use("/v1/crowd", async (c, next) => {
  if (c.req.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "600",
      },
    });
  }
  await next();
  c.res.headers.set("Access-Control-Allow-Origin", "*");
});

// Public routes
app.get("/", (c) => {
  const version = c.env.API_VERSION ?? "unknown";
  return c.json({
    title: "Personal API",
    author: "Anurag Dhungana",
    website: "https://www.anuragd.me",
    version,
    status: "ok",
    timestamp: nowIso(),
    schemaVersion: 1,
    label: "api",
    message: version,
    color: "blue",
  });
});

// Shields.io badge endpoint (returns only the required fields)
app.get("/badge", (c) => {
  const version = c.env.API_VERSION ?? "unknown";
  return c.json({
    schemaVersion: 1,
    label: "api",
    message: version,
    color: "blue",
  });
});

app.get("/openapi.json", (c) => {
  return c.json(getOpenApiDocument(c.env.API_VERSION, c.env.API_BASE_URL));
});

// API documentation (public - authorize within Swagger UI to test endpoints)
app.get("/docs", (c) => {
  const openapiUrl = `${c.env.API_BASE_URL || ''}/openapi.json`;
  return c.html(getSwaggerUiHtml(openapiUrl));
});

// Sign in with GitHub for the native apps (public; issues device sessions)
app.route("/auth/app", appAuthRoute);

// Health check (requires auth)
app.use("/health", requireAuth);
app.route("/health", healthRoute);

// Protected v1 routes
app.use("/v1/*", requireAuth);
// After writes the website shows, refresh those pages on anuragd.me.
app.use("/v1/*", siteRefresh);
// Strong ETags (304s) on the big lists the apps read at launch (middleware/body-etag.ts).
app.use("/v1/*", bodyEtag);
app.route("/", whoopIntegrationRoute);
app.route("/", spotifyIntegrationRoute);
app.route("/v1/profile", profileRoute);
app.route("/v1/now", nowRoute);
app.route("/v1/settings", settingsRoute);
app.route("/v1/projects", projectsRoute);
app.route("/v1/posts", postsRoute);
app.route("/v1/uses", usesRoute);
app.route("/v1/shelf", shelfRoute);
app.route("/v1/anilist", aniListRoute);
app.route("/v1/media", mediaRoute);
app.route("/v1/watch", watchRoute);
app.route("/v1/experience", experienceRoute);
app.route("/v1/education", educationRoute);
app.route("/v1/skills", skillsRoute);
app.route("/v1/photos", photosRoute);
app.route("/v1/blog-images", blogImagesRoute);
app.route("/v1/project-media", projectMediaRoute);
app.route("/v1/status", statusRoute);
app.route("/v1/wakatime", wakatimeRoute);
app.route("/v1/github", githubRoute);
app.route("/v1/wrapped/summary", wrappedSummaryRoute); // before /v1/wrapped/:year
app.route("/v1/wrapped", wrappedRoute);
app.route("/v1/traffic", trafficRoute);
app.route("/v1/refresh", refreshRoute);
app.route("/v1/export", exportRoute);
app.route("/v1/health/whoop", whoopHealthRoute);
app.route("/v1/health", healthDataRoute);
app.route("/v1/location", locationRoute);
app.route("/v1/finance", financeRoute);
app.route("/v1/music", musicRoute);
app.route("/v1/vault", vaultRoute);
app.route("/v1/app/signout", signOutRoute);
app.route("/v1/auth/tokens", clientTokensRoute);
app.route("/v1/documents", documentsRoute);
app.route("/v1/search", searchRoute);
app.route("/v1/capture", captureRoute);
app.route("/v1/sync/status", syncStatusRoute);
app.route("/v1/links", linksRoute);
app.route("/v1/journal", journalRoute);
app.route("/v1/highlights", highlightsRoute);
app.route("/v1/books", booksRoute);
app.route("/v1/visits", visitsRoute);
app.route("/v1/history", historyRoute);
app.route("/v1/practice", practiceRoute);
app.route("/v1/intelligence", intelligenceRoute);
app.route("/v1/discover", discoverRoute);
app.route("/v1/continuity", continuityRoute);
app.route("/v1/training", trainingRoute);
app.route("/v1/recipes", recipesRoute);
app.route("/v1/sections", sectionsRoute);
app.route("/v1/site", siteRoute);
// GET /v1/site/links and /v1/site/highlights: the reading anuragd.me shows (published rows, fixed fields).
app.route("/v1/site", siteReadingRoute);
app.route("/v1/featured", featuredRoute);
app.route("/v1/admin", adminRoute);
app.route("/v1/crowd", crowdRoute); // public — un-gated via AUTH_SKIP_PATHS

// Export Cloudflare Worker handlers
export default {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    return app.fetch(request, env, ctx);
  },
  async scheduled(event: ScheduledEvent, env: Env): Promise<void> {
    await Promise.all([
      handleScheduled(event, env),
      refreshInvitations(env, event.scheduledTime).catch(() => console.error("Practice language unavailable")),
      refreshDiscover(env, event.scheduledTime).catch(() => console.error("Publisher refresh failed")),
      syncSemanticIndex(env, { limit: 20, classify: true, now: event.scheduledTime }).catch(() =>
        console.error("Semantic index sync failed"),
      ),
      maybeRunSpecialists(env, event.scheduledTime).catch(() => console.error("Quiet specialists failed")),
      syncAniList(env, event.scheduledTime).catch(reportAniListError),
      runArticleChecks(env, new Date(event.scheduledTime)).catch(() => console.error("Reader scheduler failed")),
    ]);
    await maybeRunVaultBackup(env, new Date(event.scheduledTime));
    // Outside handleScheduled's jobs on purpose: those are listed in /v1/status.
    if (isOAuthSweepTick(new Date(event.scheduledTime))) {
      try { await pruneOAuthStates(env, new Date(event.scheduledTime)); } catch (error) { console.error("OAuth state sweep failed", error); }
    }
    // Spotify forgets after 50 plays; keep them every half hour.
    if (new Date(event.scheduledTime).getUTCMinutes() % 30 < 5) {
      try { await syncMusicPlays(env); } catch (error) { console.error("music history sync failed", error); }
    }
    // Last: a running D1 backup works for a few seconds of each tick until it's done.
    await maybeRunD1Backup(env, new Date(event.scheduledTime));
  },
  async queue(batch: MessageBatch<WhoopQueueMessage>, env: Env): Promise<void> {
    return handleWhoopQueue(batch, env);
  },
};
