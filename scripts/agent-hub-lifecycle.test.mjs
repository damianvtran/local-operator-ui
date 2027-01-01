/**
 * The hub history / archive / restore desktop slice.
 *
 *     node --test scripts/agent-hub-lifecycle.test.mjs
 *
 * Claims, each with the instrument that can falsify it:
 * 1. Every new relay op is named in both closed vocabularies (proxy union and
 *    desktop-contract control enum).
 * 2. The API module shapes each lifecycle request correctly (item id field,
 *    tenant only for org, rollback payload, archive/restore payload, delete
 *    requires confirmed, every mutation carries a requestId, revisions is a
 *    plain read).
 * 3. Archived listings use the authenticated relay ops with `archived=true`;
 *    public agents/skills/teams and org agents/skills/teams.
 * 4. The authority helper matches the server matrix per family, scope, role
 *    and archived state.
 * 5. Structured refusals classify into copy arms, an unknown-op 422 becomes
 *    the quiet unsupported message, and invalidation covers both public and
 *    org list prefixes plus revisions.
 * 6. Archived filters change the list query keys (agents, teams) while active
 *    keys stay the existing shape.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { build } from "esbuild";

const read = (path) => readFileSync(path, "utf8");
const load = async (code) => {
	const out = await build({
		stdin: { contents: code, resolveDir: process.cwd() },
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		loader: { ".css": "empty" },
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
	);
};

const NEW_OPS = [
	"agents.revisions",
	"agents.rollback",
	"agents.archive",
	"agents.restore",
	"teams.list",
	"teams.revisions",
	"teams.rollback",
	"teams.archive",
	"teams.restore",
	"teams.delete",
	"skills.list",
	"skills.revisions",
	"skills.rollback",
	"skills.archive",
	"skills.restore",
	"skills.delete",
	"org_agents.revisions",
	"org_agents.rollback",
	"org_agents.archive",
	"org_agents.restore",
	"org_agents.delete",
	"org_teams.revisions",
	"org_teams.rollback",
	"org_teams.archive",
	"org_teams.restore",
	"org_teams.delete",
	"org_skills.revisions",
	"org_skills.rollback",
	"org_skills.archive",
	"org_skills.restore",
	"org_skills.delete",
];

test("every lifecycle operation is named in both closed vocabularies", () => {
	const proxy = read("src/renderer/src/shared/api/radient/proxy.ts");
	const contract = read("src/shared/desktop-contract.ts");
	for (const op of NEW_OPS) {
		const quoted = new RegExp(`"${op.replace(".", "\\.")}"`);
		assert.match(
			proxy,
			quoted,
			`${op} missing from the renderer's RadientOperation union`,
		);
		assert.match(
			contract,
			quoted,
			`${op} missing from the radient.request control enum`,
		);
	}
});

const PROXY_STUB = `
globalThis.__lifecycleCalls = globalThis.__lifecycleCalls || [];
export async function radientProxyEnvelope(args) {
  globalThis.__lifecycleCalls.push(args);
  return { msg: "ok", result: {} };
}
export async function radientProxyData(args) {
  globalThis.__lifecycleCalls.push(args);
  return { result: {} };
}
`;

const stubProxyPlugin = {
	name: "stub-gradient-proxy",
	setup(pluginBuild) {
		pluginBuild.onResolve({ filter: /^(\.\/)?proxy$/ }, () => ({
			path: "proxy-stub",
			namespace: "proxy-stub",
		}));
		pluginBuild.onLoad({ filter: /.*/, namespace: "proxy-stub" }, () => ({
			contents: PROXY_STUB,
			loader: "js",
		}));
	},
};

const loadApi = async () => {
	const out = await build({
		stdin: {
			contents: `
				export * from "./src/renderer/src/shared/api/radient/hub-lifecycle-api";
				export { listAgents, listOrgAgents, listArchivedPublicTeams, listOrgTeams } from "./src/renderer/src/shared/api/radient/agents-api";
				export { listArchivedPublicSkills, listOrgSkills } from "./src/renderer/src/shared/api/radient/skills-api";
			`,
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		plugins: [
			stubProxyPlugin,
			{
				name: "stub-i18n",
				setup(pluginBuild) {
					pluginBuild.onResolve(
						{ filter: /^\.\.\/.*\/i18n\/messages$/ },
						() => ({
							path: "i18n-stub",
							namespace: "i18n-stub",
						}),
					);
					pluginBuild.onLoad({ filter: /.*/, namespace: "i18n-stub" }, () => ({
						contents: "export const t = (key) => key;",
						loader: "js",
					}));
				},
			},
		],
	});
	return import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
	);
};

const api = await loadApi();
const calls = () => globalThis.__lifecycleCalls;
const resetCalls = () => {
	globalThis.__lifecycleCalls = [];
};

test("lifecycle API shapes requests per family and scope", async () => {
	resetCalls();
	await api.archiveHubItem("agent", { visibility: "public" }, "agent-1");
	await api.archiveHubItem(
		"team",
		{ visibility: "org", tenantId: "org-9" },
		"team-1",
		"etag-1",
	);
	await api.restoreHubItem(
		"skill",
		{ visibility: "org", tenantId: "org-9" },
		"skill-1",
	);
	await api.rollbackHubItem("team", { visibility: "public" }, "team-2", {
		contentRevision: 3,
		ifMatch: '"etag-2"',
	});
	await api.listHubRevisions("skill", { visibility: "public" }, "skill-2");
	const [archiveAgent, archiveOrgTeam, restoreOrgSkill, rollback, revisions] =
		calls();

	assert.equal(archiveAgent.operation, "agents.archive");
	assert.equal(archiveAgent.agentId, "agent-1");
	assert.equal(archiveAgent.tenantId, undefined);
	assert.deepEqual(archiveAgent.payload, {});
	assert.match(archiveAgent.requestId, /\S+/);
	assert.equal(
		archiveAgent.confirmed,
		undefined,
		"archive is recoverable, never confirmed",
	);

	assert.equal(archiveOrgTeam.operation, "org_teams.archive");
	assert.equal(archiveOrgTeam.teamId, "team-1");
	assert.equal(archiveOrgTeam.tenantId, "org-9");
	assert.deepEqual(archiveOrgTeam.payload, { if_match: "etag-1" });

	assert.equal(restoreOrgSkill.operation, "org_skills.restore");
	assert.equal(restoreOrgSkill.skillId, "skill-1");
	assert.equal(restoreOrgSkill.tenantId, "org-9");

	assert.equal(rollback.operation, "teams.rollback");
	assert.equal(rollback.teamId, "team-2");
	assert.deepEqual(rollback.payload, {
		content_revision: 3,
		if_match: '"etag-2"',
	});
	assert.match(rollback.requestId, /\S+/);

	assert.equal(revisions.operation, "skills.revisions");
	assert.equal(revisions.skillId, "skill-2");
	assert.equal(revisions.requestId, undefined, "revisions is a read");
});

test("permanent delete always carries confirmed and a request id", async () => {
	resetCalls();
	await api.deleteHubItem("agent", { visibility: "public" }, "agent-1");
	await api.deleteHubItem(
		"team",
		{ visibility: "org", tenantId: "org-9" },
		"team-1",
	);
	await api.deleteHubItem(
		"skill",
		{ visibility: "org", tenantId: "org-9" },
		"skill-1",
	);
	const [agentDelete, teamDelete, skillDelete] = calls();
	assert.equal(agentDelete.operation, "agents.delete");
	assert.equal(agentDelete.confirmed, true);
	assert.match(agentDelete.requestId, /\S+/);
	assert.equal(teamDelete.operation, "org_teams.delete");
	assert.equal(teamDelete.confirmed, true);
	assert.equal(teamDelete.tenantId, "org-9");
	assert.equal(teamDelete.teamId, "team-1");
	assert.equal(skillDelete.operation, "org_skills.delete");
	assert.equal(skillDelete.confirmed, true);
	assert.equal(skillDelete.skillId, "skill-1");
});

test("archived lists ride the authenticated relay ops with archived=true", async () => {
	resetCalls();
	await api.listAgents(1, 12, { archived: "true" });
	await api.listOrgAgents("org-9", 1, 12, { archived: "true" });
	await api.listArchivedPublicTeams(1, 100);
	await api.listOrgTeams("org-9", true);
	await api.listArchivedPublicSkills(1, 20);
	await api.listOrgSkills("org-9", true);
	const [
		publicAgents,
		orgAgents,
		publicTeams,
		orgTeams,
		publicSkills,
		orgSkills,
	] = calls();
	assert.equal(publicAgents.operation, "agents.list");
	assert.equal(publicAgents.query.archived, "true");
	assert.equal(orgAgents.operation, "org_agents.list");
	assert.equal(orgAgents.tenantId, "org-9");
	assert.equal(orgAgents.query.archived, "true");
	assert.equal(publicTeams.operation, "teams.list");
	assert.equal(publicTeams.query.archived, "true");
	assert.equal(orgTeams.operation, "org_teams.list");
	assert.equal(orgTeams.query.archived, "true");
	assert.equal(publicSkills.operation, "skills.list");
	assert.equal(publicSkills.query.archived, "true");
	assert.equal(orgSkills.operation, "org_skills.list");
	assert.equal(orgSkills.query.archived, "true");

	resetCalls();
	await api.listOrgTeams("org-9", false);
	await api.listOrgSkills("org-9");
	for (const call of calls()) {
		assert.equal(call.query, undefined, "active org lists stay query-free");
	}
});

const lifecycle = await load(
	`export * from "./src/renderer/src/features/agent-hub/hub-lifecycle";`,
);

test("authority matches the server matrix per family, scope and archived state", () => {
	const pub = (over) =>
		lifecycle.hubLifecycleAuthority({
			family: "agent",
			visibility: "public",
			...over,
		});
	assert.deepEqual(pub({ isOwner: true }), {
		canArchive: true,
		canRestore: false,
		canDeletePermanently: false,
		canRollback: true,
		canViewHistory: true,
	});
	const ownerArchived = pub({ isOwner: true, archived: true });
	assert.equal(ownerArchived.canArchive, false);
	assert.equal(ownerArchived.canRestore, true);
	assert.equal(ownerArchived.canDeletePermanently, true);
	assert.equal(
		ownerArchived.canRollback,
		false,
		"rollback is refused while archived",
	);
	const stranger = pub({ isOwner: false, archived: true });
	assert.equal(stranger.canArchive, false);
	assert.equal(stranger.canRestore, false);
	assert.equal(stranger.canDeletePermanently, false);

	for (const family of ["agent", "team", "skill"]) {
		assert.equal(
			lifecycle.hubLifecycleAuthority({
				family,
				visibility: "public",
				isOwner: true,
			}).canArchive,
			true,
			`public ${family} owner archives`,
		);
	}
	for (const family of ["agent", "team"]) {
		const member = lifecycle.hubLifecycleAuthority({
			family,
			visibility: "org",
			role: "member",
		});
		assert.equal(
			member.canArchive,
			false,
			`org ${family} member cannot archive`,
		);
		assert.equal(
			member.canRollback,
			false,
			`org ${family} rollback needs admin`,
		);
		const admin = lifecycle.hubLifecycleAuthority({
			family,
			visibility: "org",
			role: "admin",
		});
		assert.equal(admin.canArchive, true);
		assert.equal(admin.canRollback, true);
		assert.equal(
			admin.canDeletePermanently,
			false,
			"delete needs archived state first",
		);
		const owner = lifecycle.hubLifecycleAuthority({
			family,
			visibility: "org",
			role: "owner",
			archived: true,
		});
		assert.equal(owner.canRestore, true);
		assert.equal(owner.canDeletePermanently, true);
		assert.equal(owner.canRollback, false);
	}
	const skillMember = lifecycle.hubLifecycleAuthority({
		family: "skill",
		visibility: "org",
		role: "member",
	});
	assert.equal(skillMember.canRollback, true, "org skill rollback is member+");
	assert.equal(skillMember.canViewHistory, true);
	assert.equal(skillMember.canArchive, false, "org skill archive is admin+");
	const skillAdminArchived = lifecycle.hubLifecycleAuthority({
		family: "skill",
		visibility: "org",
		role: "admin",
		archived: true,
	});
	assert.equal(skillAdminArchived.canDeletePermanently, true);
	assert.equal(skillAdminArchived.canRollback, false);
	assert.equal(
		lifecycle.hubLifecycleAuthority({
			family: "skill",
			visibility: "org",
			role: null,
		}).canRollback,
		false,
	);
});

test("refusals classify and unknown-op 422 becomes the quiet unsupported arm", () => {
	assert.equal(
		lifecycle.hubLifecycleRefusal({ code: "archive_required", status: 409 }),
		"archive_required",
	);
	assert.equal(
		lifecycle.hubLifecycleRefusal({
			code: "remote-revision-changed",
			status: 412,
		}),
		"remote_revision_changed",
	);
	assert.equal(
		lifecycle.hubLifecycleRefusal({ code: "revision_not_found", status: 404 }),
		"revision_not_found",
	);
	assert.equal(
		lifecycle.hubLifecycleRefusal({
			status: 422,
			message: "The request has invalid fields.",
		}),
		"unsupported",
		"an older local-operator answers an unknown op with this 422 validation detail",
	);
	assert.equal(
		lifecycle.hubLifecycleRefusal({ status: 422, message: "format error" }),
		null,
		"a 422 without a validation/unknown-op hint is not assumed to be an old backend",
	);
	assert.equal(
		lifecycle.hubLifecycleRefusal({
			status: 400,
			message: "unknown operation agents.revisions",
		}),
		"unsupported",
	);
	assert.equal(
		lifecycle.hubLifecycleRefusal({
			code: "unsupported-precondition",
			status: 400,
		}),
		"unsupported_precondition",
	);
	assert.equal(
		lifecycle.hubLifecycleRefusal({ status: 500, message: "boom" }),
		null,
	);
});

test("invalidation covers detail, both public and org lists, and revisions", () => {
	const prefixes = (family) =>
		lifecycle
			.hubLifecycleInvalidationPrefixes(family)
			.map((prefix) => prefix.join("/"));
	assert.deepEqual(prefixes("agent").sort(), [
		"agent-details",
		"hub-revisions",
		"org-agents",
		"public-agents",
	]);
	assert.deepEqual(prefixes("team").sort(), [
		"hub-revisions",
		"org-teams",
		"public-teams",
	]);
	assert.deepEqual(prefixes("skill").sort(), [
		"hub-revisions",
		"hub-skill",
		"hub-skills",
	]);
	assert.notDeepEqual(
		lifecycle.hubRevisionCacheKey("team", { visibility: "public" }, "team-1"),
		lifecycle.hubRevisionCacheKey(
			"team",
			{ visibility: "org", tenantId: "org-9" },
			"team-1",
		),
	);
});

test("archived filters change the agent and team list keys", async () => {
	const stubAgentsApi = {
		name: "stub-agents-api",
		setup(pluginBuild) {
			pluginBuild.onResolve(
				{ filter: /^@shared\/api\/radient\/agents-api$/ },
				() => ({
					path: "agents-api-stub",
					namespace: "agents-api-stub",
				}),
			);
			pluginBuild.onLoad(
				{ filter: /.*/, namespace: "agents-api-stub" },
				() => ({
					contents: `
					export class PublicHubError extends Error {}
					export const listAgents = async () => ({ result: {} });
					export const listOrgAgents = async () => ({ result: {} });
					export const listPublicTeams = async () => ({ result: {} });
					export const listArchivedPublicTeams = async () => ({ result: {} });
					export const getPublicTeam = async () => ({ result: {} });
					export const listOrgTeams = async () => ({ result: {} });
				`,
					loader: "js",
				}),
			);
			pluginBuild.onResolve({ filter: /^@shared\/config$/ }, () => ({
				path: "config-stub",
				namespace: "config-stub",
			}));
			pluginBuild.onLoad({ filter: /.*/, namespace: "config-stub" }, () => ({
				contents: `export const apiConfig = { radientBaseUrl: "https://hub.test" };`,
				loader: "js",
			}));
			pluginBuild.onResolve(
				{ filter: /^@shared\/api\/local-operator\/backend-error$/ },
				() => ({ path: "backend-error-stub", namespace: "backend-error-stub" }),
			);
			pluginBuild.onLoad(
				{ filter: /.*/, namespace: "backend-error-stub" },
				() => ({
					contents: "export const retryDesktopQuery = () => false;",
					loader: "js",
				}),
			);
		},
	};
	const out = await build({
		stdin: {
			contents: `
				export { publicAgentKeys, orgAgentKeys, agentListArchivedOfKey } from "./src/renderer/src/features/agent-hub/hooks/use-public-agents-query";
				export { publicTeamKeys } from "./src/renderer/src/features/agent-hub/hooks/use-public-teams-query";
				export { orgTeamKeys } from "./src/renderer/src/features/agent-hub/hooks/use-org-teams-query";
			`,
			resolveDir: process.cwd(),
		},
		bundle: true,
		format: "esm",
		platform: "node",
		write: false,
		plugins: [stubAgentsApi],
	});
	const keys = await import(
		`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString("base64")}`
	);
	const base = {
		page: 1,
		perPage: 12,
		categories: undefined,
		name: undefined,
		description: undefined,
		sort: "download_count",
		order: "desc",
	};
	assert.notDeepEqual(
		keys.publicAgentKeys.list({ ...base, archived: true }),
		keys.publicAgentKeys.list(base),
	);
	assert.equal(
		keys.agentListArchivedOfKey(
			keys.publicAgentKeys.list({ ...base, archived: true }),
		),
		true,
	);
	assert.equal(
		keys.agentListArchivedOfKey(keys.publicAgentKeys.list(base)),
		false,
	);
	assert.deepEqual(
		keys.publicAgentKeys.list(base),
		keys.publicAgentKeys.list({ ...base }),
		"active key shape stays the existing one",
	);
	assert.notDeepEqual(
		keys.publicTeamKeys.archived(1, 100),
		keys.publicTeamKeys.list(1, 100),
	);
	assert.equal(keys.publicTeamKeys.archived(1, 100)[0], "public-teams");
	assert.notDeepEqual(
		keys.orgTeamKeys.archived("org-9"),
		keys.orgTeamKeys.list("org-9"),
	);
	assert.equal(keys.orgTeamKeys.archived("org-9")[0], "org-teams");
	assert.match(
		read("src/renderer/src/features/agent-hub/hooks/use-hub-skills.ts"),
		/\.\.\.\(archived \? \["archived"\] : \[\]\)/,
		"archived skill catalogue is a separate cache entry under the hub-skills prefix",
	);
});

test("the Agents archived filter is rendered even when the active controls are inert", () => {
	const page = read("src/renderer/src/features/agent-hub/agent-hub-page.tsx");
	const start = page.indexOf('{view === "agents" && (');
	const filter = page.indexOf("<ArchivedFilter", start);
	const inertGate = page.indexOf("{!browseControlsAreInert && (", start);
	assert.ok(start !== -1 && filter > start, "the agents toolbar renders");
	assert.ok(
		inertGate > start && inertGate < filter,
		"search/category/sort stay gated on inertness, while ArchivedFilter sits outside that gate",
	);
});
