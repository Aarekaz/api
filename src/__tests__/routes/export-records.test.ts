import { expect, it } from "vitest";
import { testD1 } from "../helpers/d1";
import type { Env } from "../../types/env";
import route from "../../routes/export";
import { createDocument } from "../../services/documents";

it("exports paged private records with counts and enough data to restore journal and highlight relationships", async () => {
  const source = testD1({ migrations: "all" });
  const target = testD1({ migrations: "all" });
  const env = { DB: source.DB } as Env;
  try {
    for (let i = 0; i < 17; i++) {
      const doc = await createDocument(env, { kind: "journal", title: "Entry " + i, body: "Body " + i });
      source.db.prepare("INSERT INTO highlights(id,document_id,text,created_at,updated_at) VALUES(?,?,?,?,?)")
        .run("mark" + i, doc.id, doc.body, doc.created_at, doc.updated_at);
    }
    const response = await route.request("/", {}, env);
    expect(response.headers.get("cache-control")).toContain("no-store");
    const { records, manifest } = await response.json() as {
      records: Record<string, Record<string, unknown>[]>;
      manifest: { counts: Record<string, number> };
    };
    expect(manifest.counts).toMatchObject({ "records.documents": 17, "records.highlights": 17 });
    for (const table of ["documents", "highlights"]) {
      for (const item of records[table]) {
        const fields = Object.keys(item);
        target.db.prepare(`INSERT INTO ${table} (${fields.join(",")}) VALUES (${fields.map(() => "?").join(",")})`)
          .run(...Object.values(item));
      }
    }
    expect(target.db.prepare("SELECT count(*) AS n FROM highlights h JOIN documents d ON h.document_id = d.id AND h.text = d.body WHERE d.visibility='locked'").get()).toEqual({ n: 17 });
    for (const table of ["app_sessions", "spotify_connections", "whoop_connections", "upload_tokens"]) {
      expect(records).not.toHaveProperty(table);
    }
  } finally { source.db.close(); target.db.close(); }
});
