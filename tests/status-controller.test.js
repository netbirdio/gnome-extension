// SPDX-License-Identifier: GPL-3.0-or-later

import {NetBirdDaemonError, NetBirdVersionError} from '../netbird/client.js';
import {StatusController} from '../shell/statusController.js';

const tests = [
    ['profiles are available when policy allows them', async () => {
        const fixture = await createFixture(false);
        if (fixture.state.profileName !== 'Work' ||
            fixture.state.profiles.length !== 2)
            throw new Error('available profiles were not published');

        fixture.controller.destroy();
    }],
    ['profile policy removes Quick Settings profile actions', async () => {
        const fixture = await createFixture(true);
        if (fixture.state.profileName || fixture.state.profiles.length)
            throw new Error('disabled profiles were published');
        fixture.controller.destroy();
    }],
    ['unavailable state opens setup without trying to connect', async () => {
        const fixture = await createFixture(false);
        const handledInShell = await fixture.controller.toggleConnection();
        if (handledInShell)
            throw new Error('unavailable state was handled as a connection toggle');
        if (fixture.client.connectCalls !== 0)
            throw new Error('connection was attempted without a socket');
        fixture.controller.destroy();
    }],
    ['a failed profile switch reconnects the previous profile', async () => {
        const fixture = await createFixture(false);
        fixture.controller._snapshot = {
            ...fixture.controller._snapshot,
            connected: true,
            state: 'Connected',
        };
        fixture.client.switchError = new Error('profile "home" not found');
        await fixture.controller.selectProfile('home');
        if (fixture.client.connectedProfiles.join() !== 'work')
            throw new Error(`reconnected ${fixture.client.connectedProfiles.join()}, expected work`);
        if (!fixture.errors[0]?.message.includes('"Home" not found'))
            throw new Error(`error did not name the profile: ${fixture.errors[0]?.message}`);
        fixture.controller.destroy();
    }],
    ['warns about a session that expires within five minutes', async () => {
        const fixture = await createFixture(false);
        const deadline = Math.floor(Date.now() / 1000) + 120;
        fixture.client.emitStatus({...snapshot('Connected'), sessionExpiresAt: deadline});
        if (fixture.warnings.join() !== String(deadline))
            throw new Error(`expected one immediate warning, got ${fixture.warnings}`);
        // A repeated snapshot with the same deadline must not warn again.
        fixture.client.emitStatus({...snapshot('Connected'), sessionExpiresAt: deadline});
        if (fixture.warnings.length !== 1)
            throw new Error('the same deadline warned twice');
        fixture.controller.destroy();
    }],
    ['schedules the warning for a later deadline', async () => {
        const fixture = await createFixture(false);
        fixture.client.emitStatus({
            ...snapshot('Connected'),
            sessionExpiresAt: Math.floor(Date.now() / 1000) + 3600,
        });
        if (fixture.warnings.length || !fixture.controller._sessionWarningSourceId)
            throw new Error('the warning was not scheduled for later');
        fixture.controller.destroy();
        if (fixture.controller._sessionWarningSourceId)
            throw new Error('destroy left the warning timer running');
    }],
    ['reports a session that expires while NetBird is running', async () => {
        const fixture = await createFixture(false);
        fixture.client.emitStatus(snapshot('SessionExpired'));
        if (fixture.expired !== 0)
            throw new Error('an already expired session was reported as news');
        // The daemon passes through Idle between Connected and the expiry.
        fixture.client.emitStatus(snapshot('Connected'));
        fixture.client.emitStatus(snapshot('Idle'));
        fixture.client.emitStatus(snapshot('SessionExpired'));
        fixture.client.emitStatus(snapshot('SessionExpired'));
        if (fixture.expired !== 1)
            throw new Error(`expected one expiry report, got ${fixture.expired}`);
        // Disconnecting on purpose is not followed by an expiry report.
        fixture.client.emitStatus(snapshot('Connected'));
        await fixture.controller.toggleConnection();
        fixture.client.emitStatus(snapshot('SessionExpired'));
        if (fixture.expired !== 1)
            throw new Error('a deliberate disconnect was reported as an expiry');
        fixture.controller.destroy();
    }],
    ['an outdated daemon asks for an update instead of setup', async () => {
        const fixture = await createFixture(false);
        fixture.client.emitError(new NetBirdVersionError('0.75.1'));
        const {snapshot: state} = fixture.state;
        if (state.state !== 'UpdateRequired' || state.daemonVersion !== '0.75.1')
            throw new Error(`expected UpdateRequired for 0.75.1, got ${state.state}`);
        if (await fixture.controller.toggleConnection())
            throw new Error('an outdated daemon was handled as a connection toggle');
        if (fixture.client.connectCalls !== 0)
            throw new Error('connection was attempted on an outdated daemon');
        fixture.controller.destroy();
    }],
    ['a lost socket still asks for setup', async () => {
        const fixture = await createFixture(false);
        fixture.client.emitStatus(snapshot('Connected'));
        fixture.client.emitError(new Error('Could not connect: No such file or directory'));
        if (fixture.state.snapshot.state !== 'Unavailable')
            throw new Error(`expected Unavailable, got ${fixture.state.snapshot.state}`);
        fixture.controller.destroy();
    }],
    ['another user\'s connection is not mistaken for missing setup', async () => {
        const fixture = await createFixture(false);
        fixture.client.emitError(refusal('SESSION_HELD',
            'Connecting is refused while another user has this machine connected.',
            'sudo netbird down'));
        const {snapshot: state} = fixture.state;
        if (state.state !== 'InUse')
            throw new Error(`expected InUse, got ${state.state}`);
        if (state.refusal?.command !== 'sudo netbird down' ||
            !state.refusal.summary.startsWith('Connecting is refused'))
            throw new Error(`the daemon's guidance was lost: ${JSON.stringify(state.refusal)}`);
        if (await fixture.controller.toggleConnection())
            throw new Error('a held session was handled as a connection toggle');
        await fixture.controller.selectProfile('home');
        if (fixture.client.connectCalls !== 0 || fixture.client.switchCalls !== 0)
            throw new Error('acted on a session another user holds');
        fixture.controller.destroy();
    }],
    ['another user\'s profile still allows switching to your own', async () => {
        const fixture = await createFixture(false);
        fixture.controller._snapshot = {...fixture.controller._snapshot, state: 'Idle'};
        fixture.client.emitError(refusal('NOT_PROFILE_OWNER',
            'Following status is refused because the profile it addresses belongs ' +
            'to another user.'));
        if (fixture.state.snapshot.state !== 'ProfileNotYours')
            throw new Error(`expected ProfileNotYours, got ${fixture.state.snapshot.state}`);
        if (fixture.state.snapshot.refusal.command !== '')
            throw new Error('a refusal without a command gained one');
        if (await fixture.controller.toggleConnection())
            throw new Error('another user\'s profile was handled as a connection toggle');
        const before = fixture.client.subscribeCalls;
        await fixture.controller.selectProfile('home');
        if (fixture.client.switchCalls !== 1)
            throw new Error('switching to your own profile was blocked');
        if (fixture.client.subscribeCalls <= before)
            throw new Error('the status stream was not retried after the switch');
        fixture.client.emitStatus(snapshot('Idle'));
        if (fixture.state.snapshot.state !== 'Idle' || fixture.state.snapshot.refusal)
            throw new Error('a recovered stream kept the refusal');
        fixture.controller.destroy();
    }],
    ['an unclaimed profile carries the claim command', async () => {
        const fixture = await createFixture(false);
        fixture.client.emitError(refusal('PROFILE_UNOWNED',
            'Following status is refused because the profile it addresses has no owner.',
            'sudo netbird profile claim default'));
        const {snapshot: state} = fixture.state;
        if (state.state !== 'ProfileUnclaimed' ||
            state.refusal?.command !== 'sudo netbird profile claim default')
            throw new Error(`expected a claim command, got ${JSON.stringify(state)}`);
        fixture.controller.destroy();
    }],
    ['refresh retries a refused stream at once, without duplicating it', async () => {
        const fixture = await createFixture(false);
        fixture.client.emitError(refusal('SESSION_HELD', 'Held.', 'sudo netbird down'));
        if (!fixture.controller._reconnectSourceId)
            throw new Error('no backoff retry was scheduled');
        const before = fixture.client.subscribeCalls;
        await fixture.controller.refresh();
        if (fixture.client.subscribeCalls !== before + 1)
            throw new Error('refresh did not retry the stream');
        if (fixture.controller._reconnectSourceId)
            throw new Error('the backoff retry was left running');
        // The retried stream is live, so another refresh must not open a second one.
        await fixture.controller.refresh();
        if (fixture.client.subscribeCalls !== before + 1)
            throw new Error('refresh opened a second stream');
        fixture.controller.destroy();
    }],
    ['retryStatus reconnects a refused stream and leaves a live one alone', async () => {
        const fixture = await createFixture(false);
        const live = fixture.client.subscribeCalls;
        fixture.controller.retryStatus();
        if (fixture.client.subscribeCalls !== live)
            throw new Error('a live stream was reopened');
        fixture.client.emitError(refusal('NOT_PROFILE_OWNER', 'Not yours.'));
        fixture.controller.retryStatus();
        if (fixture.client.subscribeCalls !== live + 1 || fixture.controller._reconnectSourceId)
            throw new Error('a refused stream was not retried at once');
        fixture.client.emitStatus(snapshot('Connected'));
        if (fixture.state.snapshot.state !== 'Connected')
            throw new Error(`expected Connected, got ${fixture.state.snapshot.state}`);
        fixture.controller.destroy();
    }],
    ['connect uses the profile that is active now, not a cached one', async () => {
        const fixture = await createFixture(false);
        fixture.controller._snapshot = {...fixture.controller._snapshot, state: 'Idle'};
        // Another window switched profiles after Quick Settings last refreshed.
        fixture.client.activeProfile = 'home';
        await fixture.controller.toggleConnection();
        if (fixture.client.connectedProfiles.join() !== 'home')
            throw new Error(`connected ${fixture.client.connectedProfiles.join()}, expected home`);
        fixture.controller.destroy();
    }],
];

async function createFixture(disableProfiles) {
    const client = new FakeClient(disableProfiles);
    let state = null;
    const errors = [];
    const fixture = {client, errors, expired: 0, warnings: []};
    const controller = new StatusController({
        client,
        onActionError(_title, error) {
            errors.push(error);
        },
        onSessionExpired() {
            fixture.expired++;
        },
        onSessionWarning(deadline) {
            fixture.warnings.push(deadline);
        },
        onStateChanged(nextState) {
            state = nextState;
        },
    });

    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    fixture.controller = controller;
    Object.defineProperty(fixture, 'state', {get: () => state});
    return fixture;
}

class FakeClient {
    constructor(disableProfiles) {
        this.activeProfile = 'work';
        this.cancelled = false;
        this.connectCalls = 0;
        this.connectedProfiles = [];
        this.subscribeCalls = 0;
        this.switchCalls = 0;
        this._disableProfiles = disableProfiles;
    }

    disconnect() {
        return Promise.resolve();
    }

    switchProfile() {
        this.switchCalls++;
        return this.switchError ? Promise.reject(this.switchError) : Promise.resolve();
    }

    connect(profileId) {
        this.connectCalls++;
        this.connectedProfiles.push(profileId);
        return Promise.resolve();
    }

    destroy() {
        this.cancelled = true;
    }

    features() {
        return Promise.resolve({disableProfiles: this._disableProfiles});
    }

    profiles() {
        return Promise.resolve({
            activeProfile: this.activeProfile === 'work' ? 'Work' : 'Home',
            profiles: [
                {id: 'work', isActive: this.activeProfile === 'work', name: 'Work'},
                {id: 'home', isActive: this.activeProfile === 'home', name: 'Home'},
            ],
        });
    }

    subscribeStatus(onStatus, onError) {
        this.subscribeCalls++;
        this.emitStatus = onStatus;
        this.emitError = onError;
    }
}

for (const [name, test] of tests) {
    try {
        await test();
        print(`ok ${name}`);
    } catch (error) {
        printerr(`not ok ${name}: ${error}`);
        throw error;
    }
}

function snapshot(state) {
    return {
        connected: state === 'Connected',
        daemonVersion: '0.80.0',
        localPeer: {fqdn: '', ipv4: '', ipv6: ''},
        networksRevision: 0,
        peers: [],
        sessionExpiresAt: 0,
        state,
    };
}

// A PermissionDenied as NetBird 0.83+ sends it over the JSON gateway.
function refusal(reason, summary, command = '') {
    const metadata = command ? {command, summary} : {summary};
    return new NetBirdDaemonError({
        body: '',
        data: {
            code: 7,
            details: [{domain: 'daemon.netbird.io', metadata, reason}],
            message: command ? `${summary}\n\n${command}` : summary,
        },
        method: 'SubscribeStatus',
        socketPath: '/var/run/netbird-http.sock',
        statusCode: 403,
        statusText: 'Forbidden',
        timedOut: false,
    });
}
