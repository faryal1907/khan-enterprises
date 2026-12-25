/**
 * Prepares a BRAND NEW, EMPTY database for a separate instance of the system.
 *
 * Creates the tables, the system chart of accounts and one admin. Nothing else.
 * Unlike seed.ts it never deletes anything, and it refuses to run if the
 * database already contains data.
 *
 * Reads only the root .env.instance file (never .env), see docs/new-instance.md.
 *
 *   npm run setup:instance --workspace=@khan/prisma -- <supabase-project-ref>
 */
import { execSync } from "child_process";
import fs from "fs";
import path from "path";
import bcrypt from "bcrypt";
import dotenv from "dotenv";
import { Client, Pool } from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "./generated/client";

const ENV_FILE = path.resolve(__dirname, "../../.env.instance");

// Codes and subtypes are looked up by the API, so keep in step with seed.ts.
const SYSTEM_ACCOUNTS = [
  { code: "1001", name: "Cash", category: "ASSET", subtype: "CASH" },
  { code: "1002", name: "Bank - Main", category: "ASSET", subtype: "BANK" },
  { code: "1003", name: "Inventory", category: "ASSET", subtype: "INVENTORY" },
  { code: "1004", name: "Accounts Receivable", category: "ASSET", subtype: "AR" },
  { code: "1500", name: "Vendor Advance / Prepaid", category: "ASSET", subtype: "VENDOR_PREPAID" },
  { code: "2001", name: "Accounts Payable", category: "LIABILITY", subtype: "AP" },
  { code: "3001", name: "Owner Capital", category: "EQUITY", subtype: "EQUITY" },
  { code: "3002", name: "Owner Drawings", category: "EQUITY", subtype: "DRAWINGS" },
  { code: "3003", name: "Retained Earnings", category: "EQUITY", subtype: "EQUITY" },
  { code: "4001", name: "Sales Revenue", category: "REVENUE", subtype: "REVENUE" },
  { code: "5001", name: "Cost of Goods Sold", category: "EXPENSE", subtype: "COGS" },
  { code: "5002", name: "Salary Expense", category: "EXPENSE", subtype: "SALARY" },
  { code: "5003", name: "General Expense", category: "EXPENSE", subtype: "EXPENSE" },
] as const;

async function findTablesWithData(connection: object): Promise<string[]> {
  const client = new Client(connection);
  await client.connect();
  try {
    const { rows } = await client.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public'",
    );
    const filled: string[] = [];
    for (const { tablename } of rows) {
      const table = client.escapeIdentifier(tablename);
      const result = await client.query(`SELECT 1 FROM public.${table} LIMIT 1`);
      if (result.rowCount) filled.push(tablename);
    }
    return filled;
  } finally {
    await client.end();
  }
}

async function main() {
  if (!fs.existsSync(ENV_FILE)) {
    throw new Error(`Missing ${ENV_FILE}. See docs/new-instance.md.`);
  }
  const env = dotenv.parse(fs.readFileSync(ENV_FILE));
  const { DATABASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD, ADMIN_NAME } = env;
  if (!DATABASE_URL || !ADMIN_EMAIL || !ADMIN_PASSWORD || !ADMIN_NAME) {
    throw new Error(
      ".env.instance needs DATABASE_URL, ADMIN_EMAIL, ADMIN_PASSWORD and ADMIN_NAME.",
    );
  }
  if (ADMIN_PASSWORD.length < 10) {
    throw new Error("ADMIN_PASSWORD must be at least 10 characters.");
  }

  const url = new URL(DATABASE_URL);
  const isLocal = ["localhost", "127.0.0.1"].includes(url.hostname);
  if (url.port === "6543") {
    throw new Error("Use the Session pooler URL (port 5432), not the Transaction pooler (6543).");
  }

  // The caller has to name the target, so a wrong URL cannot slip through.
  const target = process.argv[2];
  const username = decodeURIComponent(url.username);
  const matchesTarget =
    username === `postgres.${target}` ||
    url.hostname === `db.${target}.supabase.co` ||
    (isLocal && target === "local");
  if (!target || !matchesTarget) {
    throw new Error(
      `DATABASE_URL points to ${username}@${url.hostname}, which does not match "${target ?? ""}".\n` +
        "Pass the Supabase project ref of the NEW project as the argument.",
    );
  }

  url.search = "";
  const connection = {
    connectionString: url.toString(),
    ssl: isLocal ? undefined : { rejectUnauthorized: false },
  };

  console.log(`Target: ${username}@${url.hostname}${url.pathname}`);
  const filled = await findTablesWithData(connection);
  if (filled.length) {
    throw new Error(`Database is not empty (${filled.join(", ")}). Nothing was changed.`);
  }

  console.log("Creating tables...");
  if (!isLocal) url.searchParams.set("sslmode", "require");
  execSync("npx prisma db push", {
    cwd: __dirname,
    stdio: "inherit",
    env: { ...process.env, DATABASE_URL: url.toString() },
  });

  const pool = new Pool(connection);
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 10);
    await prisma.$transaction([
      prisma.account.createMany({
        data: SYSTEM_ACCOUNTS.map((account) => ({ ...account, isSystem: true })),
      }),
      prisma.user.create({
        data: {
          email: ADMIN_EMAIL,
          passwordHash,
          fullName: ADMIN_NAME,
          role: "ADMIN",
          status: "ACTIVE",
        },
      }),
    ]);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
  console.log(`Done: ${SYSTEM_ACCOUNTS.length} accounts and 1 admin created.`);
  console.log('Next: log in and add a "Main" branch.');
}

main().catch((error) => {
  console.error(`Setup failed: ${error.message}`);
  process.exit(1);
});
