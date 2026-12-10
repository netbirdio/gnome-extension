// SPDX-License-Identifier: GPL-3.0-or-later

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {
    normalizeNetwork,
    normalizePeer,
    normalizeProfile,
    normalizeStatus,
} from '../netbird/normalize.js';

const TEST_TIMEOUT_MS = 1000;
// The cancellable is never cancelled: daemon calls require one.
const TEST_REQUEST = Object.freeze({
    cancellable: new Gio.Cancellable(),
    timeoutMs: TEST_TIMEOUT_MS,
});
const TEST_SOCKET_PATH = GLib.build_filenamev([
    GLib.get_tmp_dir(),
    `netbird-gnome-test-${GLib.uuid_string_random()}.sock`,
]);

GLib.setenv('NETBIRD_GNOME_TEST_SOCKET', TEST_SOCKET_PATH, true);

const {
    addProfile,
    checkDaemonVersion,
    connectNetBird,
    createDebugBundle,
    deselectNetworks,
    deregisterProfile,
    disconnectNetBird,
    getNetBirdFeatures,
    getNetBirdConfig,
    getNetBirdStatus,
    isNetBirdSocketAvailable,
    isNetBirdVersionSupported,
    listNetworks,
    listProfiles,
    loginNetBird,
    NETBIRD_MINIMUM_VERSION,
    NetBirdVersionError,
    NetBirdClient,
    NetBirdDaemonError,
    removeProfile,
    renameProfile,
    requestDaemonUpdate,
    requestExtendAuthSession,
    selectNetworks,
    setNetBirdConfig,
    subscribeNetBirdStatus,
    switchProfile,
    waitExtendAuthSession,
    waitForSsoLogin,
} = await import('../netbird/client.js');

const tests = [
    ['minimum supported release', () => {
        if (NETBIRD_MINIMUM_VERSION !== '0.76.0')
            throw new Error(`unexpected minimum version: ${NETBIRD_MINIMUM_VERSION}`);
    }],
    ['NetBird release comparison', () => {
        const cases = [
            ['0.75.1', false],
            ['0.76.0', true],
            ['v0.76.1', true],
            ['0.76.1-rc.1', true],
            ['0.77.0', true],
            ['1.0.0', true],
            ['development', false],
            ['', false],
        ];

        for (const [version, expected] of cases) {
            if (isNetBirdVersionSupported(version) !== expected)
                throw new Error(`unexpected support result for ${version}`);
        }
    }],
    ['Unix socket is available', () => {
        if (!isNetBirdSocketAvailable())
            throw new Error('test Unix socket was not detected');
    }],
    ['missing Unix socket is reported', async () => {
        await withoutTestSocket(() => {
            if (isNetBirdSocketAvailable())
                throw new Error('missing Unix socket was reported as available');
        });
    }],
    ['connectNetBird', () => connectNetBird({profileName: 'default', ...TEST_REQUEST})],
    ['connectNetBird with cancellable', () =>
        connectNetBird({...withCancellable(), profileName: 'default'})],
    ['connectNetBird omits an empty profile', () => withContract({
        method: 'Up',
        request: {async: true, username: GLib.get_user_name()},
    }, () => connectNetBird(TEST_REQUEST))],
    ['connectNetBird preserves Unicode profile names', () => withContract({
        method: 'Up',
        request: {
            async: true,
            profileName: 'Équipe 🐦',
            username: GLib.get_user_name(),
        },
    }, () => connectNetBird({
        profileName: 'Équipe 🐦',
        ...TEST_REQUEST,
    }))],
    ['deregisterProfile', () => deregisterProfile('default', TEST_REQUEST)],
    ['deregisterProfile with cancellable', () =>
        deregisterProfile('default', withCancellable())],
    ['deregisterProfile omits an empty profile', () => withContract({
        method: 'Logout',
        request: {username: GLib.get_user_name()},
    }, () => deregisterProfile('', TEST_REQUEST))],
    ['createDebugBundle', () => createDebugBundle(TEST_REQUEST)],
    ['createDebugBundle with cancellable', () =>
        createDebugBundle(withCancellable())],
    ['createDebugBundle serializes every exposed option', async () => {
        const result = await withContract({
            method: 'DebugBundle',
            request: {
                anonymize: true,
                systemInfo: false,
                uploadURL: '',
            },
            response: {path: '/tmp/netbird-debug.zip', uploadedKey: 'case-42'},
        }, () => createDebugBundle({
            anonymize: true,
            systemInfo: false,
            ...TEST_REQUEST,
        }));
        if (result.data.path !== '/tmp/netbird-debug.zip' ||
            result.data.uploadedKey !== 'case-42')
            throw new Error('expected DebugBundle response fields');
    }],
    ['createDebugBundle uploads only to NetBird and returns the key', async () => {
        const result = await withContract({
            method: 'DebugBundle',
            request: {
                anonymize: true,
                systemInfo: true,
                uploadURL: 'https://upload.debug.netbird.io/upload-url',
            },
            response: {path: '/tmp/netbird-debug.zip', uploadedKey: 'case-43'},
        }, () => createDebugBundle({
            anonymize: true,
            ...TEST_REQUEST,
            upload: true,
        }));
        if (result.uploadedKey !== 'case-43' || result.path !== '/tmp/netbird-debug.zip' ||
            result.uploadFailureReason !== '')
            throw new Error('expected the upload key and local path');
    }],
    ['createDebugBundle reports a failed upload with the local path', async () => {
        const result = await withContract({
            method: 'DebugBundle',
            request: {
                anonymize: false,
                systemInfo: true,
                uploadURL: 'https://upload.debug.netbird.io/upload-url',
            },
            response: {path: '/tmp/netbird-debug.zip', uploadFailureReason: 'offline'},
        }, () => createDebugBundle({...TEST_REQUEST, upload: true}));
        if (result.uploadFailureReason !== 'offline' || result.uploadedKey !== '' ||
            result.path !== '/tmp/netbird-debug.zip')
            throw new Error('expected the failure reason and local path');
    }],
    ['requestExtendAuthSession starts a browser flow', async () => {
        const flow = await withContract({
            method: 'RequestExtendAuthSession',
            request: {hasGraphicalSession: true},
            response: {
                deviceCode: 'device-1',
                verificationURIComplete: 'https://login.example/auth?x=1',
            },
        }, () => requestExtendAuthSession(TEST_REQUEST));
        if (flow.deviceCode !== 'device-1' || flow.userCode !== '' ||
            flow.verificationUriComplete !== 'https://login.example/auth?x=1')
            throw new Error('expected the extension flow fields');
    }],
    ['waitExtendAuthSession returns the new deadline', async () => {
        const expiresAt = await withContract({
            method: 'WaitExtendAuthSession',
            request: {deviceCode: 'device-1', userCode: ''},
            response: {sessionExpiresAt: '2030-01-02T03:04:05Z'},
        }, () => waitExtendAuthSession('device-1', '', TEST_REQUEST));
        if (expiresAt !== Date.UTC(2030, 0, 2, 3, 4, 5) / 1000)
            throw new Error(`unexpected deadline ${expiresAt}`);
    }],
    ['requestDaemonUpdate', () => requestDaemonUpdate(TEST_REQUEST)],
    ['requestDaemonUpdate with cancellable', () =>
        requestDaemonUpdate(withCancellable())],
    ['requestDaemonUpdate reports daemon refusal', async () => {
        const result = await withContract({
            method: 'TriggerUpdate',
            request: {},
            response: {errorMsg: 'No enforced update is pending', success: false},
        }, () => requestDaemonUpdate(TEST_REQUEST));
        if (result.success || result.errorMessage !== 'No enforced update is pending' ||
            result.message !== 'No enforced update is pending')
            throw new Error('expected normalized TriggerUpdate refusal');
    }],
    ['disconnectNetBird', () => disconnectNetBird(TEST_REQUEST)],
    ['disconnectNetBird with cancellable', () => disconnectNetBird(withCancellable())],
    ['disconnectNetBird returns an immediate disconnected state', async () => {
        const result = await disconnectNetBird(TEST_REQUEST);
        if (result.status !== 'Disconnected')
            throw new Error('expected immediate Down state');
    }],
    ['getNetBirdConfig', async () => {
        const result = await getNetBirdConfig('Work Profile', {
            ...TEST_REQUEST,
        });
        if (result.config.managementUrl !== 'https://api.netbird.io')
            throw new Error('expected GetConfig response');
    }],
    ['getNetBirdConfig preserves every settings field', async () => {
        const config = {
            blockInbound: true,
            blockLanAccess: true,
            disableAutoConnect: true,
            disableClientRoutes: true,
            disableDns: true,
            disableIpv6: true,
            disableNotifications: true,
            disableServerRoutes: true,
            disableSSHAuth: true,
            enableSSHLocalPortForwarding: true,
            enableSSHRemotePortForwarding: true,
            enableSSHRoot: true,
            enableSSHSFTP: true,
            interfaceName: 'wt0',
            lazyConnectionEnabled: true,
            managementUrl: 'https://management.example',
            mtu: '1280',
            networkMonitor: true,
            preSharedKey: '**********',
            rosenpassPermissive: true,
            serverSSHAllowed: true,
            sshJWTCacheTTL: 900,
            wireguardPort: '51820',
        };
        const result = await withContract({
            method: 'GetConfig',
            request: {
                profileName: 'profile-id',
                username: GLib.get_user_name(),
            },
            response: config,
        }, () => getNetBirdConfig('profile-id', TEST_REQUEST));
        assertObjectEqual(result.config, config, 'GetConfig response');
    }],
    ['listNetworks', async () => {
        const result = await listNetworks(TEST_REQUEST);
        if (result.networks[0]?.id !== 'office')
            throw new Error('expected normalized network');
        if (result.networks[0]?.resolvedIps?.join(', ') !== '10.0.0.1, 10.0.0.2')
            throw new Error('expected protobuf map values to be normalized');
        if (!result.networks[1]?.isExitNode)
            throw new Error('expected IPv6 default route to be an exit node');
    }],
    ['listNetworks normalizes domains, IPv4 exit nodes, and defaults', async () => {
        const result = await withContract({
            method: 'ListNetworks',
            request: {},
            response: {
                routes: [{
                    ID: 'exit-v4',
                    domains: ['example.internal', '', 4],
                    range: '10.0.0.0/8, 0.0.0.0/0',
                    resolvedIPs: {
                        empty: {},
                        host: {ips: ['10.1.2.3', null]},
                    },
                    selected: true,
                }, null],
            },
        }, () => listNetworks(TEST_REQUEST));
        const network = result.networks[0];
        if (network.id !== 'exit-v4' || !network.isExitNode || !network.selected ||
            network.domains.join(',') !== 'example.internal' ||
            network.resolvedIps.join(',') !== '10.1.2.3')
            throw new Error('expected complete network normalization');

        assertObjectEqual(result.networks[1], {
            domains: [], id: '', isExitNode: false, range: '', resolvedIps: [], selected: false,
        }, 'empty network normalization');
    }],
    ['getNetBirdFeatures', async () => {
        const features = await getNetBirdFeatures(TEST_REQUEST);
        if (!features.disableProfiles || features.disableNetworks)
            throw new Error('expected normalized daemon feature policy');
    }],
    ['getNetBirdFeatures normalizes every policy flag', async () => {
        const features = await withContract({
            method: 'GetFeatures',
            request: {},
            response: {
                disableAdvancedView: 1,
                disableNetworks: 'yes',
                disableProfiles: 0,
                disableUpdateSettings: true,
            },
        }, () => getNetBirdFeatures(TEST_REQUEST));
        assertObjectEqual(features, {
            disableAdvancedView: true,
            disableNetworks: true,
            disableProfiles: false,
            disableUpdateSettings: true,
        }, 'GetFeatures normalization');
    }],
    ['selectNetworks', () =>
        selectNetworks(['office'], TEST_REQUEST)],
    ['selectNetworks supports replacement and all routes', () => withContract({
        method: 'SelectNetworks',
        request: {all: true, append: false, networkIDs: ['office', 'lab']},
    }, () => selectNetworks(['office', 'lab'], {
        all: true,
        append: false,
        ...TEST_REQUEST,
    }))],
    ['deselectNetworks', () =>
        deselectNetworks([], {all: true, ...TEST_REQUEST})],
    ['deselectNetworks serializes selected route IDs', () => withContract({
        method: 'DeselectNetworks',
        request: {all: false, networkIDs: ['office', 'lab']},
    }, () => deselectNetworks(['office', 'lab'], TEST_REQUEST))],
    ['getNetBirdStatus', () => getNetBirdStatus(TEST_REQUEST)],
    ['getNetBirdStatus with cancellable', () => getNetBirdStatus(withCancellable())],
    ['status model normalization', async () => {
        GLib.setenv('NETBIRD_FAKE_STATUS_JSON', JSON.stringify({
            daemonVersion: '0.76.3',
            fullStatus: {
                localPeerState: {
                    fqdn: 'desktop.example.net',
                    IP: '100.64.0.1',
                    ipv6: 'fd00::1',
                },
                networksRevision: 4,
                peers: [{
                    bytesRx: '1024',
                    bytesTx: 2048,
                    fqdn: 'peer.example.net',
                    IP: '100.64.0.2',
                    ipv6: 'fd00::2',
                    connStatus: 'Connected',
                    lastWireguardHandshake: '2026-08-16T12:34:56Z',
                    latency: '0.012s',
                    networks: ['office', '', null],
                    relayed: true,
                }],
            },
            clientRoutesDisabled: true,
            sessionExpiresAt: '2026-08-16T13:34:56Z',
            status: 'Connected',
        }), true);
        try {
            const result = await getNetBirdStatus(TEST_REQUEST);
            if (result.snapshot.localPeer.fqdn !== 'desktop.example.net' ||
                result.snapshot.localPeer.ipv4 !== '100.64.0.1' ||
                result.snapshot.localPeer.ipv6 !== 'fd00::1' ||
                result.snapshot.peers[0]?.latencyMs !== 12 ||
                result.snapshot.peers[0]?.bytesRx !== 1024 ||
                result.snapshot.peers[0]?.bytesTx !== 2048 ||
                result.snapshot.peers[0]?.lastHandshake !== 1786883696 ||
                result.snapshot.peers[0]?.networks.join(',') !== 'office' ||
                !result.snapshot.peers[0]?.relayed ||
                result.snapshot.sessionExpiresAt !== 1786887296 ||
                result.snapshot.networksRevision !== 4 ||
                !result.snapshot.clientRoutesDisabled)
                throw new Error('expected complete normalized status snapshot');
        } finally {
            GLib.unsetenv('NETBIRD_FAKE_STATUS_JSON');
        }
    }],
    ['status model uses safe defaults for malformed fields', () => {
        const status = normalizeStatus({
            fullStatus: {localPeerState: null, networksRevision: 'not-a-number', peers: {}},
            sessionExpiresAt: 'not-a-timestamp',
        });
        if (status.state !== 'Unknown' || status.connected ||
            status.sessionExpiresAt !== 0 || status.peers.length !== 0 ||
            status.networksRevision !== 0 || status.clientRoutesDisabled)
            throw new Error('expected status defaults without guessed legacy fields');
    }],
    ['peer model normalizes every field', () => {
        const peer = normalizePeer({
            IP: '100.64.0.8',
            bytesRx: '12',
            bytesTx: '34',
            connStatus: 'Connecting',
            fqdn: 'peer.example',
            ipv6: 'fd00::8',
            lastWireguardHandshake: '2026-01-02T03:04:05Z',
            latency: '0.0015s',
            networks: ['one', 2, ''],
            relayed: 1,
        });
        assertObjectEqual(peer, {
            bytesRx: 12,
            bytesTx: 34,
            fqdn: 'peer.example',
            ip: '100.64.0.8',
            ipv6: 'fd00::8',
            lastHandshake: 1767323045,
            latencyMs: 2,
            networks: ['one'],
            relayed: true,
            state: 'Connecting',
        }, 'peer normalization');
    }],
    ['a peer that never shook hands has no handshake time', () => {
        // Go encodes its zero time, year 1, which parses to a negative timestamp.
        const peer = normalizePeer({lastWireguardHandshake: '0001-01-01T00:00:00Z'});
        if (peer.lastHandshake !== 0)
            throw new Error(`expected no handshake, got ${peer.lastHandshake}`);
    }],
    ['profile model normalizes every field', () => {
        assertObjectEqual(normalizeProfile({id: 3, isActive: 1, name: null}), {
            id: '', isActive: true, name: '',
        }, 'profile normalization');
    }],
    ['an expired login is reported as SessionExpired', () => {
        const expired = normalizeStatus({
            fullStatus: {
                managementState: {
                    error: 'rpc error: code = PermissionDenied desc = peer login has expired, ' +
                        'please log in once more',
                },
            },
            status: 'NeedsLogin',
        });
        const pastDeadline = normalizeStatus({
            sessionExpiresAt: '2020-01-01T00:00:00Z',
            status: 'NeedsLogin',
        });
        const neverSignedIn = normalizeStatus({
            fullStatus: {
                managementState: {
                    error: 'rpc error: code = PermissionDenied desc = no peer auth method provided',
                },
            },
            status: 'NeedsLogin',
        });
        if (expired.state !== 'SessionExpired' || pastDeadline.state !== 'SessionExpired' ||
            neverSignedIn.state !== 'NeedsLogin')
            throw new Error(`unexpected states ${expired.state} ${pastDeadline.state} ${neverSignedIn.state}`);
    }],
    ['network model only detects exact default routes', () => {
        const notExit = normalizeNetwork({ID: 'partial', range: '10.0.0.0/8, ::/1'});
        const exit = normalizeNetwork({ID: 'exit', range: ' ::/0 '});
        if (notExit.isExitNode || !exit.isExitNode)
            throw new Error('default route detection was not exact');
    }],
    ['network model drops the daemon placeholder for domain resources', () => {
        const domain = normalizeNetwork({
            ID: 'Intranet', domains: ['intranet.example'], range: 'invalid Prefix',
        });
        if (domain.range !== '' || domain.domains.join() !== 'intranet.example')
            throw new Error(`domain resource range was ${JSON.stringify(domain.range)}`);
    }],
    ['subscribeNetBirdStatus', () => new Promise((resolve, reject) => {
        const cancellable = new Gio.Cancellable();
        const states = [];
        subscribeNetBirdStatus({
            cancellable,
            onError: reject,
            onStatus: status => {
                states.push(status.state);
                if (states.length === 2) {
                    cancellable.cancel();
                    if (states.join(',') !== 'Idle,Connected')
                        reject(new Error(`unexpected stream states: ${states}`));
                    else
                        resolve();
                }
            },
        });
    })],
    ['status subscription surfaces daemon stream errors', () =>
        assertSubscriptionError('stream-error', 'subscription rejected')],
    ['a refused status stream keeps the daemon\'s refusal', () =>
        assertSubscriptionRefusal('forbidden-session-held', 'forbidden-session-held')],
    ['a refused status stream without a command keeps the summary', () =>
        assertSubscriptionRefusal('forbidden-not-owner', 'forbidden-not-owner')],
    ['a status stream refused mid-stream keeps the daemon\'s refusal', () =>
        assertSubscriptionRefusal('stream-refused-chunked', 'forbidden-unowned')],
    ['status subscription rejects non-chunked responses', () =>
        assertSubscriptionError('stream-not-chunked', 'not chunked')],
    ['status subscription rejects invalid JSON frames', () =>
        assertSubscriptionError('stream-invalid-json', 'invalid JSON')],
    ['status subscription rejects frames without results', () =>
        assertSubscriptionError('stream-invalid-frame', 'invalid frame')],
    ['status subscription reports unexpected stream completion', () =>
        assertSubscriptionError('stream-empty', 'stream ended')],
    ['a request without a Gio.Cancellable is refused', async () => {
        for (const cancellable of [undefined, null, {}]) {
            await assertRejects(
                () => getNetBirdStatus({cancellable, timeoutMs: TEST_TIMEOUT_MS}),
                'Gio.Cancellable');
        }
    }],
    ['a subscription without a Gio.Cancellable is refused', () => {
        for (const cancellable of [undefined, null, {}]) {
            let thrown = null;
            try {
                subscribeNetBirdStatus({
                    cancellable,
                    onError: () => {},
                    onStatus: () => {},
                });
            } catch (error) {
                thrown = error;
            }
            if (!(thrown instanceof TypeError))
                throw new Error(`expected a TypeError for ${cancellable}, got ${thrown}`);
        }
    }],
    ['cancelling a request ends it as cancelled, not timed out', () =>
        withResponseMode('timeout', async () => {
            const cancellable = new Gio.Cancellable();
            const request = getNetBirdStatus({cancellable, timeoutMs: 200});
            GLib.timeout_add(GLib.PRIORITY_DEFAULT, 20, () => {
                cancellable.cancel();
                return GLib.SOURCE_REMOVE;
            });
            try {
                await request;
            } catch (error) {
                if (error.timedOut ||
                    !error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    throw new Error(`expected a cancellation, got ${error}`, {cause: error});
                return;
            }
            throw new Error('a cancelled request succeeded');
        })],
    ['an already cancelled request is cancelled, not timed out', async () => {
        const cancellable = new Gio.Cancellable();
        cancellable.cancel();
        try {
            await getNetBirdStatus({cancellable, timeoutMs: 50});
        } catch (error) {
            if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                throw new Error(`expected a cancellation, got ${error}`, {cause: error});
            return;
        }
        throw new Error('an already cancelled request succeeded');
    }],
    ['an already cancelled subscription stays silent', () => new Promise((resolve, reject) => {
        const cancellable = new Gio.Cancellable();
        cancellable.cancel();
        subscribeNetBirdStatus({
            cancellable,
            onError: error => reject(new Error(`unexpected error: ${error}`)),
            onStatus: () => reject(new Error('unexpected status')),
        });
        GLib.timeout_add(GLib.PRIORITY_DEFAULT, 200, () => {
            resolve();
            return GLib.SOURCE_REMOVE;
        });
    })],
    ['getNetBirdStatus connected daemon state', () =>
        assertStatusConnected(
            '{"status":"Connected"}',
            true)],
    ['getNetBirdStatus disconnected daemon state', () =>
        assertStatusConnected(
            '{"status":"Idle"}',
            false)],
    ['getNetBirdStatus connecting daemon state', () =>
        assertStatusConnected(
            '{"status":"Connecting"}',
            false)],
    ['old status fields are not guessed', () =>
        assertStatusConnected(
            '{"daemonStatus":"Connected"}',
            false)],
    ['getNetBirdStatus profile name', () =>
        assertStatusProfileName(
            '{"status":"Connected"}',
            'Work Profile')],
    ['getNetBirdStatus daemon version', () =>
        assertStatusDaemonVersion(
            '{"status":"Connected","daemonVersion":"0.76.1"}',
            '0.76.1')],
    ['pre-0.76 daemon is rejected', () =>
        assertRejects(
            () => assertStatusDaemonVersion(
                '{"status":"Connected","daemonVersion":"0.75.1"}',
                '0.75.1'),
            'too old')],
    ['development and unreported daemon versions are accepted', () =>
        assertStatusDaemonVersion(
            '{"status":"Connected","daemonVersion":"development"}',
            'development')],
    ['checkDaemonVersion only rejects old releases', () => {
        for (const version of ['0.76.0', 'v0.81.2', 'development', '', undefined])
            checkDaemonVersion(version);
        let rejection = null;
        try {
            checkDaemonVersion('0.75.1');
        } catch (error) {
            rejection = error;
        }
        if (!(rejection instanceof NetBirdVersionError) || rejection.version !== '0.75.1')
            throw new Error(`0.75.1 was not rejected as too old: ${rejection}`);
    }],
    ['listProfiles', async () => {
        const result = await listProfiles(TEST_REQUEST);
        if (result.activeProfile !== 'default')
            throw new Error('expected protobuf isActive field to select default');
        if (result.profiles[0]?.id !== 'profile-default')
            throw new Error('expected profile ID to be preserved');
    }],
    ['listProfiles filters unusable entries and handles no active profile', async () => {
        const result = await withContract({
            method: 'ListProfiles',
            request: {username: GLib.get_user_name()},
            response: {
                profiles: [
                    {id: 'empty', isActive: true, name: ''},
                    {id: 'numeric', isActive: true, name: 5},
                    {id: 'valid', isActive: false, name: 'Personal'},
                ],
            },
        }, () => listProfiles(TEST_REQUEST));
        if (result.activeProfile !== '' || result.profiles.length !== 1 ||
            result.profiles[0].name !== 'Personal' || result.profiles[0].selected)
            throw new Error('expected invalid profiles to be filtered');
    }],
    ['listProfiles with cancellable', () => listProfiles(withCancellable())],
    ['addProfile', () => addProfile('Test Profile', TEST_REQUEST)],
    ['addProfile with cancellable', () =>
        addProfile('Test Profile', withCancellable())],
    ['removeProfile', () => removeProfile('Test Profile', TEST_REQUEST)],
    ['removeProfile with cancellable', () =>
        removeProfile('Test Profile', withCancellable())],
    ['profile mutation responses preserve daemon data', async () => {
        const added = await withContract({
            method: 'AddProfile',
            request: {profileName: 'Personal', username: GLib.get_user_name()},
            response: {id: 'generated-profile-id'},
        }, () => addProfile('Personal', TEST_REQUEST));
        if (added.profile !== 'Personal' || added.data.id !== 'generated-profile-id')
            throw new Error('expected AddProfile result data');

        const removed = await withContract({
            method: 'RemoveProfile',
            request: {profileName: 'generated-profile-id', username: GLib.get_user_name()},
            response: {id: 'generated-profile-id'},
        }, () => removeProfile('generated-profile-id', TEST_REQUEST));
        if (removed.profile !== 'generated-profile-id' ||
            removed.data.id !== 'generated-profile-id')
            throw new Error('expected RemoveProfile result data');
    }],
    ['renameProfile', () => renameProfile(
        'profile-work', 'Renamed Profile', TEST_REQUEST)],
    ['switchProfile', () => switchProfile('Work Profile', TEST_REQUEST)],
    ['switchProfile with cancellable', () =>
        switchProfile('Work Profile', withCancellable())],
    ['switchProfile returns the requested active profile', async () => {
        const result = await withContract({
            method: 'SwitchProfile',
            request: {profileName: 'profile-id', username: GLib.get_user_name()},
            response: {id: 'profile-id'},
        }, () => switchProfile('profile-id', TEST_REQUEST));
        if (result.activeProfile !== 'profile-id' || result.data.id !== 'profile-id')
            throw new Error('expected SwitchProfile result data');
    }],
    ['setNetBirdConfig', () =>
        setNetBirdConfig({
            profileName: 'Work Profile',
            disableAutoConnect: true,
        }, TEST_REQUEST)],
    ['setNetBirdConfig serializes every UI-supported setting', () => withContract({
        method: 'SetConfig',
        request: {
            blockInbound: true,
            blockLanAccess: true,
            disableAutoConnect: true,
            disableClientRoutes: true,
            disableDns: true,
            disableIpv6: true,
            disableNotifications: true,
            disableServerRoutes: true,
            disableSSHAuth: true,
            enableSSHLocalPortForwarding: true,
            enableSSHRemotePortForwarding: true,
            enableSSHRoot: true,
            enableSSHSFTP: true,
            interfaceName: 'wt0',
            lazyConnectionEnabled: true,
            managementUrl: 'https://management.example',
            mtu: 1280,
            networkMonitor: true,
            optionalPreSharedKey: '',
            profileName: 'profile-id',
            rosenpassPermissive: true,
            serverSSHAllowed: true,
            sshJWTCacheTTL: 900,
            username: GLib.get_user_name(),
            wireguardPort: 51820,
        },
    }, () => setNetBirdConfig({
        blockInbound: true,
        blockLanAccess: true,
        disableAutoConnect: true,
        disableClientRoutes: true,
        disableDns: true,
        disableIpv6: true,
        disableNotifications: true,
        disableServerRoutes: true,
        disableSSHAuth: true,
        enableSSHLocalPortForwarding: true,
        enableSSHRemotePortForwarding: true,
        enableSSHRoot: true,
        enableSSHSFTP: true,
        interfaceName: 'wt0',
        lazyConnectionEnabled: true,
        managementUrl: 'https://management.example',
        mtu: 1280,
        networkMonitor: true,
        optionalPreSharedKey: '',
        profileName: 'profile-id',
        rosenpassPermissive: true,
        serverSSHAllowed: true,
        sshJWTCacheTTL: 900,
        wireguardPort: 51820,
    }, TEST_REQUEST))],
    ['loginNetBird', async () => {
        const login = await loginNetBird({
            hostname: 'test-host',
            ...TEST_REQUEST,
        });
        if (!login.needsSsoLogin || login.userCode !== 'ABCD-EFGH' ||
            login.verificationUriComplete !== 'https://login.example/complete')
            throw new Error('expected normalized Login response');
    }],
    ['loginNetBird serializes self-hosted and setup-key fields', async () => {
        const result = await withContract({
            method: 'Login',
            request: {
                hostname: 'birdbox',
                isUnixDesktopClient: true,
                managementUrl: 'https://management.example',
                setupKey: 'TEST-SETUP-KEY',
            },
            response: {needsSSOLogin: false},
        }, () => loginNetBird({
            hostname: 'birdbox',
            managementUrl: 'https://management.example',
            setupKey: 'TEST-SETUP-KEY',
            ...TEST_REQUEST,
        }));
        assertObjectEqual(result, {
            needsSsoLogin: false,
            userCode: '',
            verificationUri: '',
            verificationUriComplete: '',
        }, 'setup-key Login response');
    }],
    ['waitForSsoLogin', async () => {
        const email = await waitForSsoLogin('ABCD-EFGH', {
            hostname: 'test-host',
            ...TEST_REQUEST,
        });
        if (email !== 'person@example.net')
            throw new Error('expected WaitSSOLogin email');
    }],
    ['waitForSsoLogin waits for the browser flow without a user code', async () => {
        const email = await waitForSsoLogin('', {
            hostname: 'test-host',
            ...TEST_REQUEST,
        });
        if (email !== 'person@example.net')
            throw new Error('expected WaitSSOLogin email for the PKCE flow');
    }],
    ['empty profile names are rejected', async () => {
        await assertRejects(() => addProfile(''), 'profile name');
        await assertRejects(() => removeProfile('  '), 'profile name');
        await assertRejects(() => renameProfile('', 'Renamed'), 'profile name');
        await assertRejects(() => renameProfile('profile-id', ''), 'profile name');
        await assertRejects(() => switchProfile(''), 'profile name');
    }],
    ['chunked response on keep-alive connection', () =>
        withResponseMode('keep-alive', () =>
            getNetBirdStatus(TEST_REQUEST))],
    ['chunked framing takes precedence over content length', () =>
        withResponseMode('chunked-with-content-length', () =>
            getNetBirdStatus(TEST_REQUEST))],
    ['connection-close response framing', () =>
        withResponseMode('unframed-close', () =>
            createDebugBundle(TEST_REQUEST))],
    ['empty success response is treated as an empty JSON message', async () => {
        const result = await withResponseMode('empty-success', () =>
            createDebugBundle(TEST_REQUEST));
        assertObjectEqual(result.data, {}, 'empty response');
    }],
    ['non-JSON success body is rejected', () =>
        assertRejectsResponseMode('non-json', 'invalid JSON')],
    ['truncated content-length response', () =>
        assertRejectsResponseMode('truncated', 'Truncated NetBird response')],
    ['malformed status line', () =>
        assertRejectsResponseMode('malformed-status', 'status line')],
    ['garbage response preamble', () =>
        assertRejectsResponseMode('garbage-preamble', 'status line')],
    ['oversized response', () =>
        assertRejectsResponseMode('oversized', 'response is too large', 5000)],
    ['unframed keep-alive response times out', () =>
        assertRejectsResponseMode('unframed-keep-alive', 'timed out', 100)],
    ['strict content-length parsing', () =>
        assertRejectsResponseMode('non-decimal-content-length', 'timed out', 100)],
    ['malformed chunk size', () =>
        assertRejectsResponseMode('malformed-chunk-size', 'chunk size')],
    ['privilege refusal', () => assertDaemonRefusal('forbidden')],
    ['session-held refusal', () => assertDaemonRefusal('forbidden-session-held')],
    ['not-owner refusal has no command', () => assertDaemonRefusal('forbidden-not-owner')],
    ['unowned-profile refusal carries the claim command', () =>
        assertDaemonRefusal('forbidden-unowned')],
    ['a refusal from another domain is not trusted', async () => {
        try {
            await withResponseMode('forbidden-foreign-domain', () =>
                createDebugBundle(TEST_REQUEST));
        } catch (error) {
            if (!(error instanceof NetBirdDaemonError) || error.refusalReason ||
                error.refusalCommand || error.message !== 'denied') {
                throw new Error(`expected a plain refusal, got: ${error}`,
                    {cause: error});
            }
            return;
        }
        throw new Error('expected the foreign refusal to reject');
    }],
    ['ordinary HTTP JSON errors preserve method and status', async () => {
        try {
            await withResponseMode('server-error', () =>
                createDebugBundle(TEST_REQUEST));
        } catch (error) {
            if (!(error instanceof NetBirdDaemonError) || error.method !== 'DebugBundle' ||
                error.statusCode !== 500 || error.message !== 'daemon exploded') {
                throw new Error(
                    `unexpected daemon error metadata: ${error}`, {cause: error});
            }

            return;
        }
        throw new Error('expected HTTP 500 to reject');
    }],
    ['external cancellation', async () => {
        const cancellable = new Gio.Cancellable();
        cancellable.cancel();
        await assertRejects(
            () => createDebugBundle({cancellable, timeoutMs: TEST_TIMEOUT_MS}),
            'cancelled');
    }],
    ['request timeout', async () => {
        try {
            await withResponseMode('timeout', () =>
                createDebugBundle({...TEST_REQUEST, timeoutMs: 100}));
        } catch (error) {
            if (!error.timedOut || error.statusText !== 'Timeout') {
                throw new Error(`expected timeout metadata, got: ${error}`, {
                    cause: error,
                });
            }
            return;
        }
        throw new Error('expected request to time out');
    }],
    ['missing socket rejects without being mislabeled as a timeout', async () => {
        await withoutTestSocket(async () => {
            try {
                await createDebugBundle(TEST_REQUEST);
            } catch (error) {
                if (error instanceof NetBirdDaemonError && error.timedOut) {
                    throw new Error(
                        'socket connection failure was mislabeled as a timeout',
                        {cause: error});
                }
                return;
            }
            throw new Error('expected a missing socket to reject');
        });
    }],
    ['NetBirdClient destroy cancels all future operations', async () => {
        const client = new NetBirdClient({queryTimeoutMs: TEST_TIMEOUT_MS});
        client.destroy();
        if (!client.cancelled)
            throw new Error('destroyed client was not marked cancelled');
        await assertRejects(() => client.profiles(), 'cancelled');
    }],
];

async function main() {
    const server = new FakeNetBirdJsonServer();
    server.startUnix(TEST_SOCKET_PATH);

    try {
        for (const [name, test] of tests)
            await assertDoesNotThrow(name, test);
    } finally {
        server.stop();
        GLib.unsetenv('NETBIRD_GNOME_TEST_SOCKET');
        GLib.unlink(TEST_SOCKET_PATH);
    }
}

async function assertDoesNotThrow(name, callback) {
    try {
        await callback();
        print(`ok ${name}`);
    } catch (error) {
        printerr(`not ok ${name}: ${error}`);
        throw error;
    }
}

async function assertStatusConnected(statusJson, expected) {
    GLib.setenv('NETBIRD_FAKE_STATUS_JSON', statusJson, true);
    try {
        const status = await getNetBirdStatus(TEST_REQUEST);
        if (status.connected !== expected)
            throw new Error(`expected connected=${expected}, got ${status.connected}`);
    } finally {
        GLib.unsetenv('NETBIRD_FAKE_STATUS_JSON');
    }
}

async function assertStatusProfileName(statusJson, expected) {
    GLib.setenv('NETBIRD_FAKE_STATUS_JSON', statusJson, true);
    GLib.setenv('NETBIRD_FAKE_ACTIVE_PROFILE', expected, true);
    try {
        const status = await getNetBirdStatus(TEST_REQUEST);
        if (status.profileName !== expected)
            throw new Error(`expected profileName=${expected}, got ${status.profileName}`);
    } finally {
        GLib.unsetenv('NETBIRD_FAKE_STATUS_JSON');
        GLib.unsetenv('NETBIRD_FAKE_ACTIVE_PROFILE');
    }
}

async function assertStatusDaemonVersion(statusJson, expected) {
    GLib.setenv('NETBIRD_FAKE_STATUS_JSON', statusJson, true);
    try {
        const status = await getNetBirdStatus(TEST_REQUEST);
        if (status.daemonVersion !== expected)
            throw new Error(`expected daemonVersion=${expected}, got ${status.daemonVersion}`);
    } finally {
        GLib.unsetenv('NETBIRD_FAKE_STATUS_JSON');
    }
}

async function assertRejects(callback, expectedMessage) {
    try {
        await callback();
    } catch (error) {
        if (!String(error).toLowerCase().includes(expectedMessage.toLowerCase())) {
            throw new Error(`expected "${expectedMessage}" error, got: ${error}`, {
                cause: error,
            });
        }
        return;
    }

    throw new Error(`expected "${expectedMessage}" error`);
}

function withCancellable() {
    return {
        cancellable: new Gio.Cancellable(),
        timeoutMs: TEST_TIMEOUT_MS,
    };
}

async function withoutTestSocket(callback) {
    const savedPath = `${TEST_SOCKET_PATH}.saved`;
    GLib.rename(TEST_SOCKET_PATH, savedPath);
    try {
        return await callback();
    } finally {
        GLib.rename(savedPath, TEST_SOCKET_PATH);
    }
}

async function withContract({method, request, response = {}}, callback) {
    GLib.setenv('NETBIRD_FAKE_EXPECT_METHOD', method, true);
    GLib.setenv('NETBIRD_FAKE_EXPECT_REQUEST', JSON.stringify(request), true);
    GLib.setenv('NETBIRD_FAKE_CONTRACT_RESPONSE', JSON.stringify(response), true);
    try {
        return await callback();
    } finally {
        GLib.unsetenv('NETBIRD_FAKE_CONTRACT_RESPONSE');
        GLib.unsetenv('NETBIRD_FAKE_EXPECT_METHOD');
        GLib.unsetenv('NETBIRD_FAKE_EXPECT_REQUEST');
    }
}

function assertSubscriptionError(responseMode, expectedMessage) {
    return withResponseMode(responseMode, () => new Promise((resolve, reject) => {
        const cancellable = new Gio.Cancellable();
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TEST_TIMEOUT_MS, () => {
            cancellable.cancel();
            reject(new Error(`subscription did not report ${responseMode}`));
            return GLib.SOURCE_REMOVE;
        });

        subscribeNetBirdStatus({
            cancellable,
            onError: error => {
                if (timeoutId)
                    GLib.Source.remove(timeoutId);
                cancellable.cancel();
                if (String(error).toLowerCase().includes(expectedMessage.toLowerCase()))
                    resolve();
                else
                    reject(new Error(`expected "${expectedMessage}" error, got: ${error}`));
            },
            onStatus: () => {
                if (timeoutId)
                    GLib.Source.remove(timeoutId);
                cancellable.cancel();
                reject(new Error(`unexpected status from ${responseMode}`));
            },
        });
    }));
}

async function withResponseMode(mode, callback) {
    GLib.setenv('NETBIRD_FAKE_RESPONSE_MODE', mode, true);
    try {
        return await callback();
    } finally {
        GLib.unsetenv('NETBIRD_FAKE_RESPONSE_MODE');
    }
}

function assertObjectEqual(actual, expected, label) {
    const actualJson = JSON.stringify(canonicalize(actual));
    const expectedJson = JSON.stringify(canonicalize(expected));
    if (actualJson !== expectedJson)
        throw new Error(`unexpected ${label}: ${actualJson}; expected ${expectedJson}`);
}

function canonicalize(value) {
    if (Array.isArray(value))
        return value.map(canonicalize);
    if (!value || typeof value !== 'object')
        return value;

    const result = {};
    for (const key of Object.keys(value).sort())
        result[key] = canonicalize(value[key]);
    return result;
}

async function assertRejectsResponseMode(mode, expectedMessage, timeoutMs = TEST_TIMEOUT_MS) {
    try {
        await withResponseMode(mode, () =>
            createDebugBundle({...TEST_REQUEST, timeoutMs}));
    } catch (error) {
        if (!String(error).includes(expectedMessage)) {
            throw new Error(`expected "${expectedMessage}" error, got: ${error}`, {
                cause: error,
            });
        }
        return;
    }

    throw new Error(`expected ${mode} response to reject`);
}

const DAEMON_REFUSALS = {
    // NetBird 0.76: a setting only root may change.
    'forbidden': {
        command: 'sudo netbird down; sudo netbird up --allow-server-ssh',
        reason: 'PRIVILEGE_REQUIRED',
        summary: 'Enabling the NetBird SSH server requires root.',
    },
    // NetBird 0.83 profile ownership: another user's live connection.
    'forbidden-session-held': {
        command: 'sudo netbird down',
        reason: 'SESSION_HELD',
        summary: 'Connecting is refused while another user has this machine connected.',
    },
    // NetBird 0.83 profile ownership: someone else's profile, nothing to run.
    'forbidden-not-owner': {
        command: '',
        reason: 'NOT_PROFILE_OWNER',
        summary: 'Changing the profile configuration is refused because the ' +
            'profile it addresses belongs to another user.',
    },
    // NetBird 0.83 profile ownership: nobody has claimed the profile yet.
    'forbidden-unowned': {
        command: 'sudo netbird profile claim default',
        reason: 'PROFILE_UNOWNED',
        summary: 'Connecting is refused because the profile it addresses has ' +
            'no owner on record. An explicit claim of the profile is needed.',
    },
};

function assertSubscriptionRefusal(responseMode, refusalKey) {
    const expected = DAEMON_REFUSALS[refusalKey];
    return withResponseMode(responseMode, () => new Promise((resolve, reject) => {
        const cancellable = new Gio.Cancellable();
        const timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, TEST_TIMEOUT_MS, () => {
            cancellable.cancel();
            reject(new Error(`subscription did not report ${responseMode}`));
            return GLib.SOURCE_REMOVE;
        });
        subscribeNetBirdStatus({
            cancellable,
            onError: error => {
                GLib.Source.remove(timeoutId);
                cancellable.cancel();
                if (!(error instanceof NetBirdDaemonError) || error.statusCode !== 403 ||
                    error.refusalReason !== expected.reason ||
                    error.refusalSummary !== expected.summary ||
                    error.refusalCommand !== expected.command)
                    reject(new Error(`refusal was lost: ${error} (${error.refusalReason})`));
                else
                    resolve();
            },
            onStatus: () => {
                GLib.Source.remove(timeoutId);
                cancellable.cancel();
                reject(new Error(`unexpected status from ${responseMode}`));
            },
        });
    }));
}

async function assertDaemonRefusal(mode) {
    const expected = DAEMON_REFUSALS[mode];
    try {
        await withResponseMode(mode, () =>
            setNetBirdConfig({
                profileName: 'Work Profile',
                disableAutoConnect: true,
            }, TEST_REQUEST));
    } catch (error) {
        if (!(error instanceof NetBirdDaemonError)) {
            throw new Error(`expected NetBirdDaemonError, got: ${error}`, {
                cause: error,
            });
        }
        if (error.refusalReason !== expected.reason) {
            throw new Error(`unexpected refusal reason: ${error.refusalReason}`,
                {cause: error});
        }
        if (error.privilegeRequired !== (expected.reason === 'PRIVILEGE_REQUIRED')) {
            throw new Error(`unexpected privilegeRequired: ${error.privilegeRequired}`,
                {cause: error});
        }
        if (error.refusalSummary !== expected.summary) {
            throw new Error(`unexpected refusal summary: ${error.refusalSummary}`,
                {cause: error});
        }
        if (error.refusalCommand !== expected.command) {
            throw new Error(`unexpected refusal command: ${error.refusalCommand}`,
                {cause: error});
        }
        const message = expected.command
            ? `${expected.summary}\n\n${expected.command}`
            : expected.summary;
        if (error.message !== message) {
            throw new Error(`unexpected refusal message: ${error.message}`,
                {cause: error});
        }
        return;
    }

    throw new Error(`expected a ${expected.reason} refusal`);
}

class FakeNetBirdJsonServer {
    constructor() {
        this._openConnections = [];
        this._service = new Gio.SocketService();
        this._service.connect('incoming', (_service, connection) => {
            void this._handleConnection(connection).catch(error => {
                if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.BROKEN_PIPE))
                    printerr(`fake server connection failed: ${error}`);
            });
            return true;
        });
        this.port = 0;
    }

    startUnix(path) {
        this._service.add_address(
            Gio.UnixSocketAddress.new(path),
            Gio.SocketType.STREAM,
            Gio.SocketProtocol.DEFAULT,
            null);
        this._service.start();
    }

    stop() {
        for (const connection of this._openConnections)
            connection.close(null);
        this._openConnections.length = 0;
        this._service.stop();
        this._service.close();
    }

    async _handleConnection(connection) {
        let keepAlive = false;
        try {
            const request = await readHttpRequest(connection.get_input_stream());
            const response = this._dispatch(request);
            keepAlive = Boolean(response.keepAlive);
            if (response.streamFrames) {
                await writeStreamResponse(
                    connection.get_output_stream(),
                    response.streamFrames,
                    response.rawStreamFrames);
            } else if (!response.noResponse) {
                await writeHttpResponse(connection.get_output_stream(), response);
            }
        } finally {
            if (keepAlive)
                this._openConnections.push(connection);
            else
                connection.close(null);
        }
    }

    _dispatch(request) {
        const method = request.path.split('/').pop();
        const responseMode = GLib.getenv('NETBIRD_FAKE_RESPONSE_MODE');

        if (request.path !== `/daemon.DaemonService/${method}`)
            throw new Error(`unexpected RPC path: ${request.path}`);
        if (request.method !== 'POST')
            throw new Error(`unexpected HTTP method: ${request.method}`);
        if (request.headers.get('content-type') !== 'application/json' ||
            request.headers.get('accept') !== 'application/json' ||
            request.headers.get('connection') !== 'close')
            throw new Error('missing required NetBird JSON request headers');

        const expectedMethod = GLib.getenv('NETBIRD_FAKE_EXPECT_METHOD');
        if (expectedMethod) {
            if (method !== expectedMethod)
                throw new Error(`unexpected RPC method: ${method}; expected ${expectedMethod}`);
            assertRequestBody(
                request.body,
                JSON.parse(GLib.getenv('NETBIRD_FAKE_EXPECT_REQUEST')));
            return {
                body: JSON.parse(GLib.getenv('NETBIRD_FAKE_CONTRACT_RESPONSE')),
                statusCode: 200,
            };
        }

        this._assertRequest(method, request.body);

        if (responseMode === 'timeout')
            return {keepAlive: true, noResponse: true};
        if (responseMode === 'non-json')
            return {body: 'not JSON', rawBody: true, statusCode: 200};
        if (responseMode === 'empty-success')
            return {body: '', contentLength: 0, rawBody: true, statusCode: 200};
        if (responseMode === 'server-error') {
            return {
                body: {message: 'daemon exploded'},
                statusCode: 500,
            };
        }
        if (responseMode === 'unframed-close')
            return {body: {}, omitFraming: true, statusCode: 200};
        if (responseMode in DAEMON_REFUSALS) {
            const {command, reason, summary} = DAEMON_REFUSALS[responseMode];
            const metadata = command ? {command, summary} : {summary};
            return {
                body: {
                    code: 7,
                    details: [{
                        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                        domain: 'daemon.netbird.io',
                        metadata,
                        reason,
                    }],
                    message: command ? `${summary}\n\n${command}` : summary,
                },
                statusCode: 403,
            };
        }
        if (responseMode === 'forbidden-foreign-domain') {
            return {
                body: {
                    code: 7,
                    details: [{
                        '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                        domain: 'example.com',
                        metadata: {command: 'sudo netbird down', summary: 'nope'},
                        reason: 'SESSION_HELD',
                    }],
                    message: 'denied',
                },
                statusCode: 403,
            };
        }
        if (responseMode === 'truncated') {
            return {
                body: '{}',
                contentLength: 3,
                rawBody: true,
                statusCode: 200,
            };
        }
        if (responseMode === 'malformed-status')
            return {body: '{}', rawBody: true, statusLine: 'HTTP/1.1 NOPE'};
        if (responseMode === 'garbage-preamble')
            return {body: '{}', rawBody: true, statusLine: 'garbage'};
        if (responseMode === 'oversized') {
            return {
                body: 'x'.repeat((8 * 1024 * 1024) + 1),
                rawBody: true,
                statusCode: 200,
            };
        }
        if (responseMode === 'unframed-keep-alive') {
            return {
                body: '{}',
                keepAlive: true,
                omitFraming: true,
                rawBody: true,
                statusCode: 200,
            };
        }
        if (responseMode === 'non-decimal-content-length') {
            return {
                body: '{}',
                contentLength: '0x10',
                keepAlive: true,
                rawBody: true,
                statusCode: 200,
            };
        }
        if (responseMode === 'malformed-chunk-size') {
            return {
                body: '{}',
                chunked: true,
                rawBody: true,
                rawWireBody: '-5\r\n{}\r\n0\r\n\r\n',
                statusCode: 200,
            };
        }

        if (method === 'SubscribeStatus') {
            // grpc-gateway's form once a stream has started: {"error": status}.
            if (responseMode === 'stream-refused-chunked') {
                const {command, reason, summary} = DAEMON_REFUSALS['forbidden-unowned'];
                return {
                    body: {
                        error: {
                            code: 7,
                            details: [{
                                '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
                                domain: 'daemon.netbird.io',
                                metadata: {command, summary},
                                reason,
                            }],
                            message: `${summary}\n\n${command}`,
                        },
                    },
                    chunked: true,
                    statusCode: 403,
                };
            }
            if (responseMode === 'stream-error') {
                return {
                    streamFrames: [{error: {message: 'subscription rejected'}}],
                };
            }
            if (responseMode === 'stream-not-chunked')
                return {body: {}, statusCode: 200};
            if (responseMode === 'stream-invalid-json') {
                return {
                    rawStreamFrames: true,
                    streamFrames: ['not-json'],
                };
            }
            if (responseMode === 'stream-invalid-frame')
                return {streamFrames: [{}]};
            if (responseMode === 'stream-empty')
                return {streamFrames: []};
        }

        if (method === 'Status') {
            const statusData = GLib.getenv('NETBIRD_FAKE_STATUS_JSON');
            if (statusData) {
                return {
                    body: JSON.parse(statusData),
                    chunked: true,
                    statusCode: 200,
                };
            }

            const response = {
                body: {
                    daemonVersion: '0.76.1',
                    status: 'Connected',
                    fullStatus: {
                        localPeerState: {
                            IP: '100.64.0.1/32',
                        },
                    },
                },
                chunked: true,
                statusCode: 200,
            };
            if (responseMode === 'keep-alive')
                response.keepAlive = true;
            if (responseMode === 'chunked-with-content-length') {
                response.contentLength = 1;
                response.keepAlive = true;
            }
            return response;
        }

        if (method === 'SubscribeStatus') {
            return {
                streamFrames: [
                    {result: {daemonVersion: '0.76.3', status: 'Idle'}},
                    {
                        result: {
                            daemonVersion: '0.76.3',
                            fullStatus: {localPeerState: {IP: '100.64.0.1/32'}},
                            status: 'Connected',
                        },
                    },
                ],
            };
        }

        if (method === 'GetActiveProfile') {
            return {
                statusCode: 200,
                body: {
                    profileName: GLib.getenv('NETBIRD_FAKE_ACTIVE_PROFILE') || 'default',
                    username: GLib.get_user_name(),
                },
            };
        }

        if (method === 'GetConfig') {
            if (request.body.profileName !== 'Work Profile')
                throw new Error(`unexpected profileName: ${request.body.profileName}`);
            if (!request.body.username)
                throw new Error('expected username');

            return {
                statusCode: 200,
                body: {
                    disableAutoConnect: false,
                    managementUrl: 'https://api.netbird.io',
                },
            };
        }

        if (method === 'ListNetworks') {
            return {
                statusCode: 200,
                body: {
                    routes: [{
                        ID: 'office',
                        range: '10.0.0.0/24',
                        resolvedIPs: {
                            office: {ips: ['10.0.0.1', '10.0.0.2']},
                        },
                        selected: true,
                    }, {
                        ID: 'exit-v6',
                        domains: [],
                        range: '0.0.0.0/0, ::/0',
                        resolvedIPs: {},
                        selected: false,
                    }],
                },
            };
        }

        if (method === 'ListProfiles') {
            return {
                statusCode: 200,
                body: {
                    profiles: [
                        {id: 'profile-default', name: 'default', isActive: true},
                        {id: 'profile-work', name: 'Work Profile', isActive: false},
                    ],
                },
            };
        }

        if (method === 'GetFeatures') {
            return {
                statusCode: 200,
                body: {
                    disableAdvancedView: false,
                    disableNetworks: false,
                    disableProfiles: true,
                    disableUpdateSettings: false,
                },
            };
        }

        if (method === 'Login') {
            return {
                statusCode: 200,
                body: {
                    needsSSOLogin: true,
                    userCode: 'ABCD-EFGH',
                    verificationURI: 'https://login.example',
                    verificationURIComplete: 'https://login.example/complete',
                },
            };
        }

        if (method === 'WaitSSOLogin') {
            return {
                statusCode: 200,
                body: {email: 'person@example.net'},
            };
        }

        if ([
            'AddProfile',
            'DebugBundle',
            'Down',
            'Logout',
            'RemoveProfile',
            'RenameProfile',
            'SelectNetworks',
            'SetConfig',
            'SwitchProfile',
            'TriggerUpdate',
            'Up',
            'DeselectNetworks',
        ].includes(method)) {
            if (method === 'SetConfig') {
                if (request.body.profileName !== 'Work Profile')
                    throw new Error(`unexpected profileName: ${request.body.profileName}`);
                if (request.body.disableAutoConnect !== true)
                    throw new Error('expected disableAutoConnect=true');
                if (!request.body.username)
                    throw new Error('expected username');
            }

            return {
                statusCode: 200,
                body: method === 'TriggerUpdate'
                    ? {success: true}
                    : {},
            };
        }

        return {
            statusCode: 404,
            body: {
                message: `unknown method: ${method}`,
            },
        };
    }

    _assertRequest(method, body) {
        switch (method) {
        case 'Status':
        case 'SubscribeStatus':
            assertRequestBody(body, {
                getFullPeerStatus: true,
                shouldRunProbes: false,
            });
            break;
        case 'GetActiveProfile':
        case 'GetFeatures':
        case 'ListNetworks':
        case 'Down':
        case 'TriggerUpdate':
            assertRequestBody(body, {});
            break;
        case 'Up':
            assertRequestBody(body, {
                async: true,
                profileName: 'default',
                username: GLib.get_user_name(),
            });
            break;
        case 'Logout':
            assertRequestBody(body, {
                profileName: 'default',
                username: GLib.get_user_name(),
            });
            break;
        case 'GetConfig':
            assertRequestBody(body, {
                profileName: 'Work Profile',
                username: GLib.get_user_name(),
            });
            break;
        case 'ListProfiles':
            assertRequestBody(body, {username: GLib.get_user_name()});
            break;
        case 'AddProfile':
        case 'RemoveProfile':
            assertRequestBody(body, {
                profileName: 'Test Profile',
                username: GLib.get_user_name(),
            });
            break;
        case 'SwitchProfile':
            assertRequestBody(body, {
                profileName: 'Work Profile',
                username: GLib.get_user_name(),
            });
            break;
        case 'RenameProfile':
            assertRequestBody(body, {
                handle: 'profile-work',
                newProfileName: 'Renamed Profile',
                username: GLib.get_user_name(),
            });
            break;
        case 'Login':
            assertRequestBody(body, {
                hostname: 'test-host',
                isUnixDesktopClient: true,
            });
            break;
        case 'WaitSSOLogin':
            // Device-code flow sends the code; the browser (PKCE) flow sends ''.
            assertRequestBody(body, {
                hostname: 'test-host',
                userCode: body.userCode === '' ? '' : 'ABCD-EFGH',
            });
            break;
        case 'SelectNetworks':
            assertRequestBody(body, {
                all: false,
                append: true,
                networkIDs: ['office'],
            });
            break;
        case 'DeselectNetworks':
            assertRequestBody(body, {
                all: true,
                networkIDs: [],
            });
            break;
        case 'SetConfig':
            assertRequestBody(body, {
                disableAutoConnect: true,
                profileName: 'Work Profile',
                username: GLib.get_user_name(),
            });
            break;
        case 'DebugBundle':
            assertRequestBody(body, {
                anonymize: false,
                systemInfo: true,
                uploadURL: '',
            });
            break;
        default:
            throw new Error(`unexpected RPC method: ${method}`);
        }
    }
}

function assertRequestBody(actual, expected) {
    assertObjectEqual(actual, expected, 'request body');
}

function readHttpRequest(stream) {
    const decoder = new TextDecoder();
    let text = '';
    let headerEnd = -1;
    let contentLength = null;

    return new Promise((resolve, reject) => {
        function readNext() {
            stream.read_bytes_async(4096, GLib.PRIORITY_DEFAULT, null, (source, result) => {
                try {
                    const bytes = source.read_bytes_finish(result);
                    if (bytes.get_size() === 0) {
                        resolve(parseHttpRequest(text));
                        return;
                    }

                    text += decoder.decode(bytes.toArray());
                    if (headerEnd === -1) {
                        headerEnd = text.indexOf('\r\n\r\n');
                        if (headerEnd !== -1)
                            contentLength = parseContentLength(text.slice(0, headerEnd));
                    }

                    if (headerEnd !== -1) {
                        const body = text.slice(headerEnd + 4);
                        if (contentLength === null ||
                            new TextEncoder().encode(body).length >= contentLength) {
                            resolve(parseHttpRequest(text));
                            return;
                        }
                    }

                    readNext();
                } catch (error) {
                    reject(error);
                }
            });
        }

        readNext();
    });
}

function parseHttpRequest(text) {
    const headerEnd = text.indexOf('\r\n\r\n');
    const headerText = text.slice(0, headerEnd);
    const [requestLine, ...headerLines] = headerText.split('\r\n');
    const [method, path] = requestLine.split(' ');
    const body = text.slice(headerEnd + 4).trim();
    const headers = new Map();
    for (const line of headerLines) {
        const separator = line.indexOf(':');
        if (separator !== -1) {
            headers.set(
                line.slice(0, separator).trim().toLowerCase(),
                line.slice(separator + 1).trim());
        }
    }

    return {
        body: body ? JSON.parse(body) : {},
        headers,
        method,
        path,
    };
}

function parseContentLength(headerText) {
    const line = headerText
        .split('\r\n')
        .find(value => value.toLowerCase().startsWith('content-length:'));
    if (!line)
        return null;

    const value = Number(line.slice(line.indexOf(':') + 1).trim());
    return Number.isFinite(value) ? value : null;
}

function writeHttpResponse(stream, {
    body,
    chunked = false,
    contentLength = null,
    omitFraming = false,
    rawBody = false,
    rawWireBody = null,
    statusCode = 200,
    statusLine = null,
}) {
    const responseBody = rawBody ? body : JSON.stringify(body);
    const responseBodyBytes = new TextEncoder().encode(responseBody);
    const reason = statusCode === 200 ? 'OK' : 'Error';
    const headers = [
        statusLine ?? `HTTP/1.1 ${statusCode} ${reason}`,
        'Content-Type: application/json',
    ];
    let wireBody = responseBody;

    if (chunked) {
        headers.push('Transfer-Encoding: chunked');
        wireBody = `${responseBodyBytes.length.toString(16)}\r\n${responseBody}\r\n0\r\n\r\n`;
    } else if (!omitFraming) {
        headers.push(`Content-Length: ${contentLength ?? responseBodyBytes.length}`);
    }

    if (chunked && contentLength !== null)
        headers.push(`Content-Length: ${contentLength}`);
    if (rawWireBody !== null)
        wireBody = rawWireBody;

    const response = `${headers.join('\r\n')}\r\n\r\n${wireBody}`;

    const encoded = new TextEncoder().encode(response);
    let offset = 0;

    return new Promise((resolve, reject) => {
        function writeNext() {
            if (offset >= encoded.length) {
                resolve();
                return;
            }

            const chunk = encoded.slice(offset, offset + 65536);
            stream.write_all_async(
                chunk,
                GLib.PRIORITY_DEFAULT,
                null,
                (source, result) => {
                    try {
                        source.write_all_finish(result);
                        offset += chunk.length;
                        writeNext();
                    } catch (error) {
                        reject(error);
                    }
                });
        }

        writeNext();
    });
}

function writeStreamResponse(stream, frames, rawFrames = false) {
    const chunks = frames.flatMap(frame => {
        const json = rawFrames ? String(frame) : JSON.stringify(frame);
        return [json, '\n'];
    });
    const wireBody = `${chunks
        .map(chunk => {
            const length = new TextEncoder().encode(chunk).length.toString(16);
            return `${length}\r\n${chunk}\r\n`;
        })
        .join('')}0\r\n\r\n`;
    const response = [
        'HTTP/1.1 200 OK',
        'Content-Type: application/json',
        'Transfer-Encoding: chunked',
        '',
        wireBody,
    ].join('\r\n');

    return new Promise((resolve, reject) => {
        stream.write_all_async(
            new TextEncoder().encode(response),
            GLib.PRIORITY_DEFAULT,
            null,
            (source, result) => {
                try {
                    source.write_all_finish(result);
                    resolve();
                } catch (error) {
                    reject(error);
                }
            });
    });
}

await main();
