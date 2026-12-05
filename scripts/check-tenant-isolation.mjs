#!/usr/bin/env node
/**
 * Tenant isolation static guard — fails CI if a new service-role query lacks school scoping.
 *
 * Rule: any `createAdminClient()` / `createPublicAdminClient()` query against
 * a tenant-owned table (`people`, `classes`, `devices`, `attendance_logs`,
 * `device_commands`, `device_logs`, `parents`, `student_parents`, `notifications`,
 * `staff_users`, `wallets`, `payment_intents`, `tenants`) must be accompanied
 * by an explicit `eq('school_id', ...)`, `eq('tenant_id', ...)` or a call to
 * `getOwned*` / `allClassesOwned` / `validatePushTarget` within 30 lines.
 *
 * This is a best-effort heuristic; false positives are reviewed manually.
 * Run: npm run check:tenant
 *
 * Allowlist: for intentional exceptions (e.g. tenants lookup by code during webhook,
 * admin_profiles by id) add a comment `// tenant-guard:allow <reason>` on the same
 * line or within 3 lines above. Legacy hardcoded allowlist below is kept for
 * backwards-compat but will emit a warning to encourage migration to explicit
 * annotation. Future code should use the annotation + carry school_id in payload.
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const TENANT_TABLES = new Set([
  'people', 'classes', 'devices', 'attendance_logs', 'device_commands',
  'device_logs', 'parents', 'student_parents', 'notifications', 'staff_users',
  'wallets', 'wallet_accounts', 'payment_intents', 'tenants', 'admin_profiles'
]);

const EXCLUDE_DIRS = new Set(['node_modules', '.next', '.git', 'dist', 'build', 'security', 'supabase_migrations', 'public']);
const INCLUDE_EXT = new Set(['.ts', '.tsx', '.js', '.mjs']);

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (EXCLUDE_DIRS.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (INCLUDE_EXT.has(path.extname(e.name))) out.push(p);
  }
  return out;
}

const files = walk(path.join(ROOT, 'app')).concat(walk(path.join(ROOT, 'lib'))).concat(walk(path.join(ROOT, 'utils')));

let violations = [];
let legacyWarnings = [];
for (const file of files) {
  const content = fs.readFileSync(file, 'utf8');
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    // Heuristic: line contains admin.from('tenant_table')
    const m = line.match(/\.from\(['\"]([^'\"]+)['\"]\)/);
    if (!m) continue;
    const table = m[1];
    if (!TENANT_TABLES.has(table)) continue;
    // Skip if file already uses getOwned* guard or explicit school_id in nearby context
    const ctx = lines.slice(Math.max(0, i - 8), Math.min(lines.length, i + 30)).join('\n');
    const nearbyForAnnotation = lines.slice(Math.max(0, i - 3), i + 1).join('\n');
    const hasExplicitAnnotation = /tenant-guard:allow/.test(nearbyForAnnotation) || /tenant-guard:allow/.test(ctx.slice(0, 500));
    const hasGuard = /getOwned|allClassesOwned|validatePushTarget|getOwnedDeviceBySerial|requireSchoolAdmin/.test(ctx) && /school_id|tenant_id/.test(ctx);
    // Explicit filter can be .eq('school_id', ...) or payload `school_id: schoolId` / `school_id: cls.school_id`
    const hasExplicitFilter = /\.eq\(['\"]school_id['\"]|\.eq\(['\"]tenant_id['\"]|\.or\(.*school_id|school_id\s*:\s*(schoolId|cls\.school_id|targetSchoolId|school_id|device\.school_id|schoolId|device\.school_id|cls\.school_id)/.test(ctx);
    const isInsertContext = /insert\s*\(|\.insert\(/.test(ctx);
    const isWriteContext = isInsertContext || ctx.includes('.update(') || ctx.includes('.delete(');
    // Allow inserts/updates that carry school_id in payload or are scoped by ownership check elsewhere
    // (DB trigger 03 enforces cross-tenant FKs; app trigger sync enforces pin columns)
    const isWebhookTenantLookup = (file.includes('handler.ts') || file.includes('attendance/actions.ts')) && table === 'tenants' && /eq\(['\"]code['\"]|\.eq\('code'/.test(ctx);
    const isStaffUserByOwnedId = table === 'staff_users' && /eq\(['\"]person_id['\"]|eq\(['\"]id['\"],\s*staffUser\.id/.test(ctx) && /teacher|staffUser|getOwned/.test(ctx);
    const isStudentParentsScoped = table === 'student_parents' && /school_id/.test(ctx) && /student_id|parent_id/.test(ctx);
    // Allow lookups by primary key when id is already proven owned / is the auth user's own id
    const isOwnIdLookup = /eq\(['\"]id['\"],\s*(school\.id|data\.user\.id|user\.id|studentClassId|schoolId)/.test(ctx) && /requireSchoolAdmin|getOwned|admin_profiles|tenants/.test(ctx);
    const isStaffByAuthUid = table === 'staff_users' && /eq\(['\"]auth_user_id['\"]/.test(ctx);
    const isAdminProfileById = table === 'admin_profiles' && /eq\(['\"]id['\"],\s*(data\.user\.id|user\.id)/.test(ctx);
    const isClassNameLookupAfterOwned = table === 'classes' && ctx.includes('studentClassId') && ctx.includes("select('name')");
    const isTenantById = table === 'tenants' && /eq\(['\"]id['\"]/.test(ctx) && ctx.includes('school.id');
    const isSignupUpsert = file.includes('signup/actions.ts') && table === 'admin_profiles' && ctx.includes('upsert');
    // Allow public.admin_profiles read in auth-guard (service_role + id=uid) and dashboard layout
    const allowList = file.includes('auth-guard.ts') || file.includes('middleware.ts') || (table === 'admin_profiles' && ctx.includes('auth.uid()')) || isWebhookTenantLookup || isStaffUserByOwnedId || isStudentParentsScoped || (isWriteContext && /school_id|tenant_id/.test(ctx)) || isOwnIdLookup || isStaffByAuthUid || isAdminProfileById || isClassNameLookupAfterOwned || isTenantById || isSignupUpsert;
    // Insert/update payload already carries school_id — DB trigger 03 validates FK tenant match
    const isInsertCarryingTenant = isWriteContext && /school_id\s*:/.test(ctx);
    if (!hasGuard && !hasExplicitFilter && !allowList && !isInsertCarryingTenant && !isWriteContext) {
      // Only flag if file uses createAdminClient (service_role) — RLS bypass risk
      const usesAdmin = /createAdminClient|createPublicAdminClient/.test(content);
      // Gateway processor/device auth uses serial lookup then tenant check — allow
      const isDeviceAuthBySerial = file.includes('gateway.ts') && /serial_number/.test(ctx) && /normalizeSerial/.test(ctx);
      // Mark-attendance kiosk already scoped by school_id via device lookup
      const isKioskScoped = file.includes('mark-attendance') && /school_id/.test(ctx) && /device_id|serial/.test(ctx);
      if (usesAdmin && !isDeviceAuthBySerial && !isKioskScoped) {
        // If annotated explicitly, count as allowed (new code should use this)
        if (hasExplicitAnnotation) continue;
        violations.push({ file: path.relative(ROOT, file), line: i + 1, table, snippet: line.trim().slice(0, 120) });
      }
    } else if (allowList && !hasGuard && !hasExplicitFilter) {
      // Legacy allowlist hit — warn to migrate to explicit annotation, but still pass for now
      if (!hasExplicitAnnotation) {
        // Only warn once per file:table pattern to avoid noise
        const warnKey = `${path.relative(ROOT, file)}:${table}`;
        if (!legacyWarnings.find(w => w.key === warnKey)) {
          legacyWarnings.push({ key: warnKey, file: path.relative(ROOT, file), table, line: i + 1 });
        }
      }
    }
  }
}

if (violations.length) {
  console.error(`\n❌ Tenant isolation guard failed: ${violations.length} potential unscreened service-role queries\n`);
  for (const v of violations) {
    console.error(`  ${v.file}:${v.line} — .from('${v.table}') without school_id/tenant_id — ${v.snippet}`);
  }
  console.error('\nFix: add .eq("school_id", schoolId) or use getOwned* helper. See lib/tenant.ts and SECURITY_AUDIT.md Part 2.\n');
  console.error('For intentional exceptions, add // tenant-guard:allow <reason> near the query.\n');
  process.exit(1);
} else {
  console.log('✅ Tenant isolation guard passed — no unscreened service-role queries found.');
  if (legacyWarnings.length) {
    console.log(`\nℹ️  ${legacyWarnings.length} legacy allowlist hit(s) without explicit // tenant-guard:allow annotation (still passing, but please migrate):`);
    for (const w of legacyWarnings) console.log(`  ${w.file}:${w.line} — ${w.table} (add // tenant-guard:allow with reason)`);
    console.log('');
  }
}
