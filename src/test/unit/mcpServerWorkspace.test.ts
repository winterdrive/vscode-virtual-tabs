import { spawnSync } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/** Runs the bundled server over stdio, with a temporary home so the user's cache is untouched. */
let temp: string, server: string, home: string, a: string, b: string;
const clients: Client[] = [];

beforeAll(async () => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-mcp-')));
    server = path.join(temp, 'server.cjs');
    await esbuild.build({
        entryPoints: ['mcp-server/src/index.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: server
    });
});
beforeEach(() => {
    const dir = fs.mkdtempSync(path.join(temp, 'case-'));
    [home, a, b] = ['home', 'work tree a', 'b'].map(name => path.join(dir, name));
    [home, a, b].forEach(folder => fs.mkdirSync(folder));
});
afterEach(async () => { await Promise.all(clients.splice(0).map(client => client.close())); });
afterAll(() => fs.rmSync(temp, { recursive: true, force: true }));

const env = () => ({ ...process.env as Record<string, string>, HOME: home, USERPROFILE: home });
const statePath = () => path.join(home, '.virtualtabs-mcp-state.json');

async function connect(args: string[], roots?: string[]) {
    const client = new Client({ name: 'test', version: '1' }, { capabilities: roots ? { roots: { listChanged: true } } : {} });
    if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map(uri => ({ uri })) }));
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [server, ...args], env: env(), stderr: 'ignore' }));
    clients.push(client);
    const call = async (name: string, params: object = {}) => {
        const result = await client.callTool({ name, arguments: params as Record<string, unknown> });
        return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };
    const root = async () => (await call('list_groups')).data?.workspaceRoot as string | undefined;
    return { client, call, root };
}

/** Roots are exchanged after the connection is ready, so wait for the expected state. */
async function eventually(read: () => Promise<unknown>, expected: unknown) {
    for (let i = 0; i < 50 && (await read()) !== expected; i++) await new Promise(r => setTimeout(r, 50));
    expect(await read()).toBe(expected);
}

const vscodeUri = (folder: string) => pathToFileURL(folder).toString().replace(/^file:\/\/\/([A-Za-z]):/, 'file:///$1%3A');

test('follows percent-encoded MCP Roots, and their changes', async () => {
    const roots = [vscodeUri(a)];
    const { client, root } = await connect([], roots);
    await eventually(root, path.resolve(a));
    roots[0] = vscodeUri(b);
    await client.sendRootsListChanged();
    await eventually(root, path.resolve(b));
}, 30000);

test('does not fall back to the folder of an earlier session when the client has no root', async () => {
    fs.writeFileSync(statePath(), JSON.stringify({ lastWorkspaceRoot: a }));
    await eventually((await connect([])).root, a);
    await eventually((await connect([], [])).root, undefined);
    await eventually((await connect([], [vscodeUri(path.join(b, 'missing'))])).root, undefined);
    await eventually((await connect(['--workspace-root', path.join(b, 'missing')])).root, undefined);
    // An explicit folder stays when the client reports no roots.
    await eventually((await connect(['--workspace-root', b], [])).root, path.resolve(b));
}, 30000);

test('a pinned server ignores Roots and the shared cache', async () => {
    fs.writeFileSync(statePath(), JSON.stringify({ lastWorkspaceRoot: b }));
    const { client, root } = await connect(['--pin-workspace', '--workspace-root', a], [vscodeUri(b)]);
    await client.sendRootsListChanged();
    await new Promise(r => setTimeout(r, 1500));
    expect(await root()).toBe(path.resolve(a));
    expect(JSON.parse(fs.readFileSync(statePath(), 'utf8'))).toEqual({ lastWorkspaceRoot: b });
}, 30000);

test('pinning requires an existing folder', () => {
    for (const args of [[], ['--workspace-root', path.join(a, 'missing')]]) {
        const result = spawnSync(process.execPath, [server, '--pin-workspace', ...args], { env: env(), input: '', timeout: 15000 });
        expect(result.status).toBe(1);
    }
}, 40000);

test('get_group returns files of the group and its subgroups', async () => {
    fs.writeFileSync(path.join(a, 'one.ts'), '');
    fs.mkdirSync(path.join(a, '.vscode'));
    fs.writeFileSync(path.join(a, '.vscode', 'virtualTab.json'), JSON.stringify([
        { id: 'p', name: 'Parent', files: ['one.ts'], fileMeta: { 'one.ts': { label: 'Entry' } } },
        { id: 'c', name: 'Child', parentGroupId: 'p', files: [pathToFileURL(path.join(a, 'gone.ts')).toString()] },
        { id: 'x', name: 'Other', files: [] }
    ]));
    const { call } = await connect(['--pin-workspace', '--workspace-root', a]);
    const { data } = await call('get_group', { groupId: 'p' });
    expect(data).toEqual({
        workspaceRoot: path.resolve(a),
        groups: [
            { id: 'p', name: 'Parent', files: [{ path: 'one.ts', exists: true, label: 'Entry' }] },
            { id: 'c', name: 'Child', parentGroupId: 'p', files: [{ path: 'gone.ts', exists: false }] }
        ]
    });
    expect((await call('get_group', { groupId: 'nope' })).error.type).toBe('not_found');
}, 30000);

test('servers of two sessions can write to the same folder at once', async () => {
    const args = ['--pin-workspace', '--workspace-root', a];
    const [first, second] = await Promise.all([connect(args), connect(args)]);
    const results: Array<{ success: boolean }> = [];
    await Promise.all([first, second].map(async ({ call }, session) => {
        for (let i = 0; i < 8; i++) {
            results.push(i % 2
                ? await call('append_group_to_json', { group_name: `${session}-${i}`, files: ['one.ts'] })
                : await call('create_group', { name: `${session}-${i}` }));
        }
    }));
    // A reported conflict is fine; a success that is missing from the file is not.
    const saved = JSON.parse(fs.readFileSync(path.join(a, '.vscode', 'virtualTab.json'), 'utf8'));
    expect(saved).toHaveLength(results.filter(r => r.success).length);
    expect(saved.length).toBeGreaterThan(8);
}, 30000);

test('describes tool parameters with their real types, and only the needed ones as required', async () => {
    const { client } = await connect(['--workspace-root', a]);
    const tools = Object.fromEntries((await client.listTools()).tools.map(tool => [tool.name, tool.inputSchema]));

    expect(tools.create_group).toMatchObject({
        type: 'object',
        properties: { name: { type: 'string' }, files: { type: 'array', items: { type: 'string' } } },
        required: ['name']
    });
    expect(tools.create_bookmark.properties?.line).toMatchObject({ type: 'number', description: expect.any(String) });
    expect(tools.move_group.properties?.direction).toMatchObject({ type: 'string', enum: ['up', 'down'] });
    expect(tools.append_group_to_json.properties?.files).toMatchObject({
        anyOf: [{ type: 'array', items: { type: 'string' } }, { type: 'string' }]
    });
    expect(tools.explore_project.required ?? []).toEqual([]);
    expect(tools.list_groups).toEqual({ type: 'object', properties: {} });
}, 30000);

test('accepts numbers and lists sent as text', async () => {
    for (const name of ['a.ts', 'b.ts']) fs.writeFileSync(path.join(a, name), 'one\ntwo\n');
    const { call } = await connect(['--workspace-root', a]);
    const groupId = (await call('create_group', { name: 'G' })).data.group.id;

    expect((await call('add_files_to_group', { groupId, files: '["a.ts"]' })).data.added).toEqual(['a.ts']);
    const bookmark = { groupId, filePath: 'a.ts', label: 'x' };
    expect((await call('create_bookmark', { ...bookmark, line: '1' })).data.line).toBe(1);
    expect((await call('create_bookmark', { ...bookmark, line: '' })).success).toBe(false);
    expect((await call('explore_project', { extension: 'ts', maxResults: '1' })).data.files).toHaveLength(1);
}, 30000);
