// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    addProfile,
    connectNetBird,
    createDebugBundle,
    deselectNetworks,
    deregisterProfile,
    disconnectNetBird,
    getNetBirdConfig,
    getNetBirdFeatures,
    getNetBirdStatus,
    listNetworks,
    listProfiles,
    loginNetBird,
    NetBirdDaemonError,
    removeProfile,
    renameProfile,
    requestDaemonUpdate,
    selectNetworks,
    setNetBirdConfig,
    subscribeNetBirdStatus,
    switchProfile,
    waitForSsoLogin,
} from '../netbird/client.js';

const TIMEOUT_MS = 15000;
// The cancellable is never cancelled: daemon calls require one.
const REQUEST = Object.freeze({
    cancellable: new Gio.Cancellable(),
    timeoutMs: TIMEOUT_MS,
});
const STATE_TIMEOUT_SECONDS = 45;
const MANAGEMENT_URL = GLib.getenv('NETBIRD_TEST_MANAGEMENT_URL') || '';
const SETUP_KEY_FILE = GLib.getenv('NETBIRD_TEST_SETUP_KEY_FILE') || '';
const FAILURES = [];

const SETTINGS = [
    {api: 'serverSSHAllowed', label: 'Allow SSH', type: 'boolean'},
    {api: 'blockInbound', label: 'Block Inbound', type: 'boolean'},
    {api: 'blockLanAccess', label: 'Block LAN Access', type: 'boolean'},
    {api: 'disableAutoConnect', label: 'Connect on Startup', type: 'boolean'},
    {api: 'disableClientRoutes', label: 'Disable Client Routes', type: 'boolean'},
    {api: 'disableDns', label: 'Disable DNS', type: 'boolean'},
    {api: 'disableIpv6', label: 'Disable IPv6', type: 'boolean'},
    {api: 'disableServerRoutes', label: 'Disable Server Routes', type: 'boolean'},
    {api: 'disableSSHAuth', label: 'Disable SSH Authentication', type: 'boolean'},
    {api: 'interfaceName', label: 'Interface Name', type: 'idempotent'},
    {api: 'wireguardPort', label: 'Interface Port', type: 'integer'},
    {api: 'sshJWTCacheTTL', label: 'JWT Cache TTL', type: 'integer-toggle'},
    {api: 'managementUrl', label: 'Management URL', type: 'idempotent'},
    {api: 'mtu', label: 'MTU', type: 'integer'},
    {api: 'networkMonitor', label: 'Network Monitor', type: 'boolean'},
    {api: 'disableNotifications', label: 'Notifications', type: 'boolean'},
    {api: 'optionalPreSharedKey', label: 'Pre-shared Key', read: 'preSharedKey', type: 'secret'},
    {api: 'rosenpassEnabled', label: 'Quantum Resistance', type: 'boolean'},
    {api: 'rosenpassPermissive', label: 'Quantum Resistance Permissive Mode', type: 'boolean'},
    {api: 'enableSSHLocalPortForwarding', label: 'SSH Local Port Forwarding', type: 'boolean'},
    {api: 'enableSSHRemotePortForwarding', label: 'SSH Remote Port Forwarding', type: 'boolean'},
    {api: 'enableSSHRoot', label: 'SSH Root Login', type: 'boolean'},
    {api: 'enableSSHSFTP', label: 'SSH SFTP', type: 'boolean'},
];

const RECONNECT_SETTINGS = new Set([
    'blockInbound',
    'blockLanAccess',
    'disableClientRoutes',
    'disableDns',
    'disableIpv6',
    'disableServerRoutes',
    'interfaceName',
    'managementUrl',
    'mtu',
    'networkMonitor',
    'optionalPreSharedKey',
    'rosenpassEnabled',
    'rosenpassPermissive',
    'serverSSHAllowed',
    'wireguardPort',
]);

async function main() {
    if (GLib.getenv('NETBIRD_LIVE_FULL') !== '1')
        throw new Error('Set NETBIRD_LIVE_FULL=1 to authorize reversible mutations');

    const originalStatus = await run('Status and GetActiveProfile', () =>
        getNetBirdStatus(REQUEST));
    const originalProfiles = await run('ListProfiles', () =>
        listProfiles(REQUEST));
    const originalProfile = originalProfiles.profiles.find(profile => profile.isActive);
    const originalHandle = originalProfile?.id || originalProfile?.name ||
        originalStatus.profileName;
    if (!originalHandle)
        throw new Error('daemon did not report an active profile');

    await run('GetConfig', () =>
        getNetBirdConfig(originalHandle, REQUEST));
    await run('GetFeatures', () => getNetBirdFeatures(REQUEST));
    await run('SubscribeStatus', firstStatusSnapshot);
    await testSettings(originalHandle);
    await keepTesting('Networks feature group', testNetworks);
    await keepTesting('Diagnostics feature group', testDiagnostics);
    await keepTesting('WaitSSOLogin feature', testInvalidSsoWait);
    if (SETUP_KEY_FILE) {
        await keepTesting('Disposable profile feature group', () =>
            testDisposableProfile(originalHandle, originalStatus.status));
    } else {
        print('ok disposable profile Login/Logout skipped (no setup-key file)');
    }
    await keepTesting('Connection feature group', () =>
        testConnectionCycle(originalHandle, originalStatus.status));

    const restoredProfiles = await listProfiles(REQUEST);
    const restored = restoredProfiles.profiles.find(profile => profile.isActive);
    if (restored?.id !== originalProfile?.id || restored?.name !== originalProfile?.name)
        throw new Error('active profile was not restored');
    await assertStateRestored(originalStatus.status);
    print('ok original profile and connection state restored');
    if (FAILURES.length > 0)
        throw new Error(`${FAILURES.length} live feature check(s) failed`);
}

async function testSettings(profileHandle) {
    for (const setting of SETTINGS) {
        await keepTesting(`SetConfig ${setting.label}`, () =>
            testSetting(profileHandle, setting));
    }
}

async function testSetting(profileHandle, setting) {
    const before = await getNetBirdConfig(profileHandle, REQUEST);
    const readField = setting.read ?? setting.api;
    if (!(readField in before.config))
        throw new Error(`${setting.label} is missing from GetConfig`);

    const original = before.config[readField];
    const candidate = candidateValue(setting, original);
    if (candidate.skip) {
        print(`ok SetConfig ${setting.label} protected value preserved`);
        return;
    }

    let changed = false;
    let testError = null;
    try {
        try {
            await setNetBirdConfig({
                [setting.api]: candidate.value,
                profileName: profileHandle,
            }, REQUEST);
            changed = !sameValue(candidate.value, original);
        } catch (error) {
            if (error instanceof NetBirdDaemonError && error.privilegeRequired) {
                print(`ok SetConfig ${setting.label} structured privilege refusal`);
                return;
            }
            throw error;
        }

        let after = await getNetBirdConfig(profileHandle, REQUEST);
        if (!sameValue(after.config[readField], candidate.value) &&
            RECONNECT_SETTINGS.has(setting.api)) {
            await reconnectIfConnected(profileHandle);
            after = await getNetBirdConfig(profileHandle, REQUEST);
        }
        if (!sameValue(after.config[readField], candidate.value)) {
            throw new Error(
                `${setting.label} readback mismatch: ${after.config[readField]}`);
        }
        print(`ok SetConfig ${setting.label} write and readback`);
    } catch (error) {
        testError = error;
    }

    if (changed) {
        await setNetBirdConfig({
            [setting.api]: original,
            profileName: profileHandle,
        }, REQUEST);
        const restored = await getNetBirdConfig(
            profileHandle, REQUEST);
        if (!sameValue(restored.config[readField], original))
            throw new Error(`${setting.label} was not restored`);
    }

    if (testError)
        throw testError;
}

async function reconnectIfConnected(profileHandle) {
    const status = await getNetBirdStatus(REQUEST);
    if (status.status !== 'Connected' && status.status !== 'Connecting')
        return;
    await disconnectNetBird(REQUEST);
    await waitForState('Idle');
    await connectNetBird({profileName: profileHandle, ...REQUEST});
    await waitForState('Connected');
}

function candidateValue(setting, original) {
    switch (setting.type) {
    case 'boolean':
        return {value: !original};
    case 'integer-toggle': {
        const value = Number(original);
        return {value: Number.isFinite(value) && value < 2147483647 ? value + 1 : 900};
    }
    case 'integer':
        return {value: Number(original)};
    case 'idempotent':
        return {value: String(original ?? '')};
    case 'secret':
        return String(original ?? '') === ''
            ? {value: ''}
            : {skip: true};
    default:
        throw new Error(`unknown setting test type: ${setting.type}`);
    }
}

function sameValue(left, right) {
    if (typeof left === 'boolean' || typeof right === 'boolean')
        return Boolean(left) === Boolean(right);
    if (!Number.isNaN(Number(left)) && !Number.isNaN(Number(right)) &&
        String(left) !== '' && String(right) !== '')
        return Number(left) === Number(right);

    return String(left ?? '') === String(right ?? '');
}

async function testNetworks() {
    const initial = await run('ListNetworks', () =>
        listNetworks(REQUEST));
    const route = initial.networks.find(network => network.id && !network.isExitNode) ||
        initial.networks.find(network => network.id);
    if (!route) {
        print('ok SelectNetworks/DeselectNetworks skipped (daemon returned no routes)');
        return;
    }

    try {
        if (route.selected) {
            await run('DeselectNetworks', () =>
                deselectNetworks([route.id], REQUEST));
            await assertNetworkSelection(route.id, false);
            await run('SelectNetworks restore', () =>
                selectNetworks([route.id], {append: true, ...REQUEST}));
        } else {
            await run('SelectNetworks', () =>
                selectNetworks([route.id], {append: true, ...REQUEST}));
            await assertNetworkSelection(route.id, true);
            await run('DeselectNetworks restore', () =>
                deselectNetworks([route.id], REQUEST));
        }
        await assertNetworkSelection(route.id, route.selected);
    } catch (error) {
        await restoreNetwork(route);
        throw error;
    }
}

async function restoreNetwork(route) {
    const current = await listNetworks(REQUEST);
    const selected = current.networks.find(network => network.id === route.id)?.selected;
    if (selected === route.selected)
        return;
    if (route.selected)
        await selectNetworks([route.id], {append: true, ...REQUEST});
    else
        await deselectNetworks([route.id], REQUEST);
}

async function assertNetworkSelection(id, expected) {
    const networks = await listNetworks(REQUEST);
    const route = networks.networks.find(network => network.id === id);
    if (!route || route.selected !== expected)
        throw new Error(`network ${id} selected=${route?.selected}; expected ${expected}`);
}

async function testDiagnostics() {
    const bundle = await run('DebugBundle', () => createDebugBundle({
        anonymize: true,
        systemInfo: false,
        ...REQUEST,
    }));
    if (!bundle.data.path && !bundle.data.uploadedKey)
        throw new Error('DebugBundle returned no path or upload key');

    const update = await run('TriggerUpdate', () =>
        requestDaemonUpdate(REQUEST));
    if (typeof update.success !== 'boolean')
        throw new Error('TriggerUpdate returned no success flag');
}

async function testInvalidSsoWait() {
    try {
        await waitForSsoLogin('INVALID-LIVE-TEST-CODE', {
            ...REQUEST,
            hostname: GLib.get_host_name(),
            timeoutMs: 1000,
        });
    } catch {
        print('ok WaitSSOLogin invalid-code error');
        return;
    }
    throw new Error('WaitSSOLogin unexpectedly accepted an invalid code');
}

async function testDisposableProfile(originalHandle, originalState) {
    const suffix = GLib.uuid_string_random().slice(0, 8);
    const firstName = `GNOME API Test ${suffix}`;
    const secondName = `GNOME API Renamed ${suffix}`;
    let temporaryHandle = '';

    try {
        if (originalState === 'Connected' || originalState === 'Connecting') {
            await run('Down before disposable profile', () =>
                disconnectNetBird(REQUEST));
            await waitForState('Idle');
        }

        const added = await run('AddProfile', () =>
            addProfile(firstName, REQUEST));
        temporaryHandle = String(added.data.id ?? '');
        if (!temporaryHandle)
            throw new Error('AddProfile returned no profile ID');

        await run('RenameProfile', () => renameProfile(
            temporaryHandle, secondName, REQUEST));
        await run('SwitchProfile disposable', () =>
            switchProfile(temporaryHandle, REQUEST));

        const setupKey = readSecretFile(SETUP_KEY_FILE);
        const login = await run('Login disposable profile', () => loginNetBird({
            ...REQUEST,
            managementUrl: MANAGEMENT_URL,
            setupKey,
            timeoutMs: 60000,
        }));
        if (login.needsSsoLogin)
            throw new Error('setup-key Login unexpectedly requested SSO');

        await run('Up disposable profile', () => connectNetBird({
            profileName: temporaryHandle,
            ...REQUEST,
        }));
        await waitForState('Connected');
        await run('Logout disposable profile', () =>
            deregisterProfile(temporaryHandle, REQUEST));
    } finally {
        await restoreOriginalProfile(originalHandle, originalState, temporaryHandle);
    }
}

function readSecretFile(path) {
    const [ok, contents] = Gio.File.new_for_path(path).load_contents(null);
    if (!ok)
        throw new Error('could not read the setup-key file');
    const secret = new TextDecoder().decode(contents).trim();
    if (!secret)
        throw new Error('setup-key file is empty');
    return secret;
}

async function restoreOriginalProfile(originalHandle, originalState, temporaryHandle) {
    try {
        await disconnectNetBird(REQUEST);
    } catch {
        // The disposable profile may already be logged out and idle.
    }
    await switchProfile(originalHandle, REQUEST);
    if (temporaryHandle) {
        try {
            await removeProfile(temporaryHandle, REQUEST);
            print('ok RemoveProfile disposable cleanup');
        } catch (error) {
            printerr(`not ok RemoveProfile disposable cleanup: ${error}`);
            throw error;
        }
    }
    if (originalState === 'Connected' || originalState === 'Connecting') {
        await connectNetBird({profileName: originalHandle, ...REQUEST});
        await waitForState('Connected');
    }
}

async function testConnectionCycle(profileHandle, originalState) {
    if (originalState === 'Connected' || originalState === 'Connecting') {
        await run('Down connection cycle', () =>
            disconnectNetBird(REQUEST));
        await run('Status reaches Idle', () => waitForState('Idle'));
        await run('Up connection cycle', () => connectNetBird({
            profileName: profileHandle,
            ...REQUEST,
        }));
        await run('Status reaches Connected', () => waitForState('Connected'));
    } else if (originalState === 'Idle') {
        await run('Up connection cycle', () => connectNetBird({
            profileName: profileHandle,
            ...REQUEST,
        }));
        await run('Status reaches Connected', () => waitForState('Connected'));
        await run('Down connection cycle', () =>
            disconnectNetBird(REQUEST));
        await run('Status reaches Idle', () => waitForState('Idle'));
    } else {
        print(`ok connection cycle skipped from ${originalState}`);
    }
}

async function assertStateRestored(originalState) {
    if (originalState === 'Connected' || originalState === 'Connecting')
        await waitForState('Connected');
    else if (originalState === 'Idle')
        await waitForState('Idle');
}

function firstStatusSnapshot() {
    return new Promise((resolve, reject) => {
        const cancellable = new Gio.Cancellable();
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TIMEOUT_MS, () => {
            cancellable.cancel();
            reject(new Error('SubscribeStatus timed out'));
            return GLib.SOURCE_REMOVE;
        });

        subscribeNetBirdStatus({
            cancellable,
            onError: error => {
                GLib.Source.remove(timeoutId);
                reject(error);
            },
            onStatus: snapshot => {
                GLib.Source.remove(timeoutId);
                cancellable.cancel();
                if (!snapshot.state)
                    reject(new Error('SubscribeStatus returned no state'));
                else
                    resolve(snapshot);
            },
        });
    });
}

async function waitForState(expected) {
    const deadline = GLib.get_monotonic_time() +
        STATE_TIMEOUT_SECONDS * GLib.USEC_PER_SEC;
    let last = '';
    while (GLib.get_monotonic_time() < deadline) {
        const status = await getNetBirdStatus(REQUEST);
        last = status.status;
        if (last === expected)
            return status;
        await delay(250);
    }
    throw new Error(`expected ${expected}, last state was ${last}`);
}

function delay(milliseconds) {
    return new Promise(resolve => {
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, milliseconds, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    });
}

async function run(name, callback) {
    try {
        const result = await callback();
        print(`ok ${name}`);
        return result;
    } catch (error) {
        printerr(`not ok ${name}: ${error}`);
        throw error;
    }
}

async function keepTesting(name, callback) {
    try {
        return await callback();
    } catch (error) {
        FAILURES.push({error, name});
        printerr(`not ok ${name}: ${error}`);
        return null;
    }
}

await main();
