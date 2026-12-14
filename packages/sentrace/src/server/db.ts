import type { PgPoolClientLike, PgPoolLike } from "./schema.ts";

export interface EnsuredProject {
  projectId: number;
  slug: string;
  name: string;
  publicKey: string;
}

function loadNodeBuiltin(name: string): unknown {
  try {
    const proc =
      typeof process !== "undefined"
        ? (process as unknown as { getBuiltinModule?: (n: string) => unknown })
        : undefined;
    if (proc && typeof proc.getBuiltinModule === "function") {
      const mod = proc.getBuiltinModule(name);
      if (mod) {
        return mod;
      }
    }
    if (typeof module !== "undefined" && typeof module.require === "function") {
      return module.require("node:" + name);
    }
  } catch (_err) {
    // Ignore in Edge/browser
  }
  return null;
}

export function getNodeCrypto(): {
  randomBytes(size: number): { toString(enc: string): string };
  createHash(alg: string): { update(data: string): { digest(enc: string): string } };
  timingSafeEqual?(a: Uint8Array, b: Uint8Array): boolean;
} | null {
  return loadNodeBuiltin("crypto") as {
    randomBytes(size: number): { toString(enc: string): string };
    createHash(alg: string): { update(data: string): { digest(enc: string): string } };
    timingSafeEqual?(a: Uint8Array, b: Uint8Array): boolean;
  } | null;
}

export function sha256Hex(input: string): string {
  const cryptoMod = getNodeCrypto();
  if (!cryptoMod) {
    throw new Error("Sentrace server crypto operations require a Node.js runtime.");
  }
  return cryptoMod.createHash("sha256").update(input).digest("hex");
}

export function randomHex(bytes: number): string {
  const cryptoMod = getNodeCrypto();
  if (cryptoMod) {
    return cryptoMod.randomBytes(bytes).toString("hex");
  }
  let out = "";
  for (let i = 0; i < bytes * 2; i += 1) {
    out += Math.floor(Math.random() * 16).toString(16);
  }
  return out;
}

export function constantTimeEqual(a: string, b: string): boolean {
  const cryptoMod = getNodeCrypto();
  if (cryptoMod && typeof cryptoMod.timingSafeEqual === "function" && typeof Buffer !== "undefined") {
    const bufA = Buffer.from(a, "utf8");
    const bufB = Buffer.from(b, "utf8");
    if (bufA.length !== bufB.length) {
      return false;
    }
    return cryptoMod.timingSafeEqual(bufA, bufB);
  }
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

export function createPgPool(databaseUrl: string): PgPoolLike {
  let pgMod: { Pool?: new (opts: { connectionString: string }) => PgPoolLike } | null = null;
  try {
    if (typeof module !== "undefined" && typeof module.require === "function") {
      const pkgName = "p" + "g";
      pgMod = module.require(pkgName) as { Pool?: new (opts: { connectionString: string }) => PgPoolLike };
    }
  } catch (_err) {
    pgMod = null;
  }

  if (!pgMod || typeof pgMod.Pool !== "function") {
    try {
      const mod = loadNodeBuiltin("module") as {
        createRequire?: (filename: string) => (id: string) => unknown;
      } | null;
      if (mod && typeof mod.createRequire === "function") {
        const cwdPath =
          typeof process !== "undefined" && typeof process.cwd === "function"
            ? process.cwd() + "/package.json"
            : "/package.json";
        const req = mod.createRequire(cwdPath);
        pgMod = req("p" + "g") as { Pool?: new (opts: { connectionString: string }) => PgPoolLike };
      }
    } catch (_err2) {
      pgMod = null;
    }
  }

  if (!pgMod || typeof pgMod.Pool !== "function") {
    throw new Error(
      "Sentrace self-hosted mode requires the 'pg' package. Install it with `npm install pg` or `pnpm add pg`."
    );
  }

  const pool = new pgMod.Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 5000
  });
  if (pool && typeof pool.on === "function") {
    pool.on("error", (err: unknown) => {
      const msg =
        err && typeof err === "object" && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      console.warn("[sentrace] PostgreSQL idle client error:", msg);
    });
  }
  return pool;
}

export async function withPgTransaction<T>(
  pool: PgPoolLike,
  fn: (client: PgPoolClientLike) => Promise<T>
): Promise<T> {
  if (typeof pool.connect === "function") {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      try {
        await client.query("ROLLBACK");
      } catch (_rollbackErr) {
        // Ignore rollback failure
      }
      throw err;
    } finally {
      client.release();
    }
  }
  return fn(pool as unknown as PgPoolClientLike);
}

export async function ensureProjectAndKey(
  pool: PgPoolLike,
  slug: string,
  name?: string
): Promise<EnsuredProject> {
  const cleanSlug = slug.trim();
  const cleanName = (name && name.trim()) || cleanSlug;

  const projectRes = await pool.query<{ id: string | number; name: string; slug: string }>(
    `INSERT INTO sentrace_projects (name, slug, created_at, updated_at)
     VALUES ($1, $2, NOW(), NOW())
     ON CONFLICT (slug)
     DO UPDATE SET updated_at = sentrace_projects.updated_at
     RETURNING id, name, slug`,
    [cleanName, cleanSlug]
  );

  const projectRow = projectRes.rows[0]!;
  const projectId = Number(projectRow.id);

  const existingKeyRes = await pool.query<{ public_key: string }>(
    `SELECT public_key
     FROM sentrace_project_keys
     WHERE project_id = $1 AND active = TRUE AND revoked_at IS NULL
     ORDER BY id ASC
     LIMIT 1`,
    [projectId]
  );

  if (existingKeyRes.rows.length > 0 && existingKeyRes.rows[0]) {
    return {
      projectId,
      slug: projectRow.slug,
      name: projectRow.name,
      publicKey: existingKeyRes.rows[0].public_key
    };
  }

  const newPublicKey = randomHex(16);
  const insertedKeyRes = await pool.query<{ public_key: string }>(
    `INSERT INTO sentrace_project_keys (project_id, public_key, active, created_at)
     VALUES ($1, $2, TRUE, NOW())
     ON CONFLICT (public_key) DO NOTHING
     RETURNING public_key`,
    [projectId, newPublicKey]
  );

  if (insertedKeyRes.rows.length > 0 && insertedKeyRes.rows[0]) {
    return {
      projectId,
      slug: projectRow.slug,
      name: projectRow.name,
      publicKey: insertedKeyRes.rows[0].public_key
    };
  }

  const retryRes = await pool.query<{ public_key: string }>(
    `SELECT public_key
     FROM sentrace_project_keys
     WHERE project_id = $1 AND active = TRUE AND revoked_at IS NULL
     ORDER BY id ASC
     LIMIT 1`,
    [projectId]
  );

  return {
    projectId,
    slug: projectRow.slug,
    name: projectRow.name,
    publicKey: retryRes.rows[0] ? retryRes.rows[0].public_key : newPublicKey
  };
}

export async function authenticateProjectKey(
  pool: PgPoolLike,
  projectId: number,
  publicKey: string
): Promise<boolean> {
  if (!Number.isFinite(projectId) || projectId <= 0 || !publicKey) {
    return false;
  }
  const res = await pool.query<{ public_key: string }>(
    `SELECT public_key
     FROM sentrace_project_keys
     WHERE project_id = $1 AND active = TRUE AND revoked_at IS NULL`,
    [projectId]
  );
  if (res.rows.length === 0) {
    constantTimeEqual(sha256Hex(publicKey), "0".repeat(64));
    return false;
  }
  const providedDigest = sha256Hex(publicKey);
  let matched = false;
  for (const row of res.rows) {
    if (
      constantTimeEqual(sha256Hex(row.public_key), providedDigest) &&
      constantTimeEqual(row.public_key, publicKey)
    ) {
      matched = true;
    }
  }
  return matched;
}
