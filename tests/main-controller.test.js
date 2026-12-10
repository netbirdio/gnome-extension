// SPDX-License-Identifier: GPL-3.0-or-later

import {NetBirdDaemonError} from '../netbird/client.js';
import {MainController} from '../prefs/mainController.js';

const tests = [
    ['Status does not replace a refused stream with another user\'s state', async () => {
        const fixture = await createFixture();
        fixture.client.emitError(refusal('SESSION_HELD'));
        // Status answers any local user and reports the other user's tunnel.
        fixture.client.status = () => Promise.resolve({snapshot: snapshot('Connected')});
        await fixture.controller.refresh();
        if (fixture.state.snapshot.state !== 'InUse')
            throw new Error(`expected InUse, got ${fixture.state.snapshot.state}`);
        fixture.controller.destroy();
    }],
    ['the connection switch does nothing while access is refused', async () => {
        const fixture = await createFixture();
        fixture.client.emitError(refusal('SESSION_HELD'));
        await fixture.controller.toggleConnection();
        if (fixture.client.connectCalls || fixture.client.disconnectCalls)
            throw new Error('acted on a session another user holds');
        fixture.controller.destroy();
    }],
    ['a recovered stream lets Status through again', async () => {
        const fixture = await createFixture();
        fixture.client.emitError(refusal('SESSION_HELD'));
        await fixture.controller.refresh();
        fixture.client.emitStatus(snapshot('Idle'));
        // The state change starts its own refresh; let it finish first.
        await fixture.controller.refresh();
        fixture.client.status = () => Promise.resolve({snapshot: snapshot('Connected')});
        await fixture.controller.refresh();
        if (fixture.state.snapshot.state !== 'Connected')
            throw new Error(`expected Connected, got ${fixture.state.snapshot.state}`);
        fixture.controller.destroy();
    }],
    ['exit nodes and resources stay locked while client routes are off', async () => {
        const fixture = await createFixture();
        fixture.client.status = () => Promise.resolve({
            snapshot: {...snapshot('Connected'), clientRoutesDisabled: true},
        });
        await fixture.controller.refresh();
        await fixture.controller.selectExitNode('exit');
        await fixture.controller.setNetworkSelected('office', true);
        if (fixture.client.selectCalls || fixture.client.deselectCalls)
            throw new Error('changed routes the daemon is not applying');
        fixture.controller.destroy();
    }],
];

async function createFixture() {
    const client = new FakeClient();
    let state = null;
    const controller = new MainController({
        client,
        onError() {},
        onStateChanged(nextState) {
            state = nextState;
        },
    });
    await controller.refresh();
    const fixture = {client, controller};
    Object.defineProperty(fixture, 'state', {get: () => state});
    return fixture;
}

class FakeClient {
    constructor() {
        this.cancelled = false;
        this.connectCalls = 0;
        this.deselectCalls = 0;
        this.disconnectCalls = 0;
        this.selectCalls = 0;
    }

    status() {
        return Promise.resolve({snapshot: snapshot('Idle')});
    }

    profiles() {
        return Promise.resolve({
            activeProfile: 'Work',
            profiles: [{id: 'work', isActive: true, name: 'Work'}],
        });
    }

    networks() {
        return Promise.resolve({
            networks: [
                {id: 'exit', isExitNode: true, selected: false},
                {id: 'office', isExitNode: false, selected: false},
            ],
        });
    }

    selectNetworks() {
        this.selectCalls++;
        return Promise.resolve();
    }

    deselectNetworks() {
        this.deselectCalls++;
        return Promise.resolve();
    }

    features() {
        return Promise.resolve({});
    }

    connect() {
        this.connectCalls++;
        return Promise.resolve();
    }

    disconnect() {
        this.disconnectCalls++;
        return Promise.resolve();
    }

    destroy() {
        this.cancelled = true;
    }

    subscribeStatus(onStatus, onError) {
        this.emitStatus = onStatus;
        this.emitError = onError;
    }
}

function snapshot(state) {
    return {
        clientRoutesDisabled: false,
        connected: state === 'Connected',
        daemonVersion: '0.84.1',
        localPeer: {fqdn: '', ipv4: '', ipv6: ''},
        networksRevision: 0,
        peers: [],
        sessionExpiresAt: 0,
        state,
    };
}

// A PermissionDenied as NetBird 0.83+ sends it over the JSON gateway.
function refusal(reason) {
    const summary = 'Following status is refused while another user has this ' +
        'machine connected.';
    return new NetBirdDaemonError({
        body: '',
        data: {
            code: 7,
            details: [{domain: 'daemon.netbird.io', metadata: {summary}, reason}],
            message: summary,
        },
        method: 'SubscribeStatus',
        socketPath: '/var/run/netbird-http.sock',
        statusCode: 403,
        statusText: 'Forbidden',
        timedOut: false,
    });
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
