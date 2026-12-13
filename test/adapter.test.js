'use strict';

const setup = require('@iobroker/legacy-testing');
const { readFileSync } = require('node:fs');
const { createSocket } = require('node:dgram');

let objects = null;
let states = null;

function checkConnection(done, counter) {
    counter ||= 0;
    if (counter > 20) {
        done?.('Cannot check connection after 20 attempts');
        return;
    }

    states.getState('serial-gps.0.info.connection', (err, state) => {
        if (err) {
            console.error(err);
        }
        if (state?.val) {
            done();
        } else {
            setTimeout(() => checkConnection(done, counter + 1), 1000);
        }
    });
}

async function waitForValue(id, expected, timeoutMs = 10000) {
    const until = Date.now() + timeoutMs;
    let state;
    do {
        state = await new Promise(resolve => states.getState(id, (_err, state) => resolve(state)));
        if (typeof state?.val === 'number' && Math.abs(state.val - expected) < 0.000001) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < until);
    throw new Error(`State ${id} expected to be ${expected} but found ${state?.val}`);
}

let interval = null;

function sendDataToImitateConnection() {
    interval ||= setInterval(() => {
        const sock = createSocket('udp4');
        const buf = Buffer.from('GNGGA,191721.000,4331.6629,N,01557.8394,E,2,18,0.70,-4.7,M,40.9,M,,*5F', 'utf8');

        sock.send(buf, 0, buf.length, 50547, '127.0.0.1', (err) => {
            sock.close();
            if (err) {
                console.log('Cannot send data to imitate connection', err);
            }
        });

        sock.on('error', (err) => {
            sock.close();
            console.log('Cannot send data to imitate connection', err);
        });
    }, 1000);
}

describe.only('serial-gps: Test parser', () => {
    before('serial-gps: Start js-controller', function (_done) {
        //
        this.timeout(600000); // because of the first installation from npm
        setup.adapterStarted = false;

        setup.setupController(async () => {
            const config = await setup.getAdapterConfig();
            // enable adapter
            config.common.enabled = true;
            config.common.loglevel = 'debug';
            config.native.test = true;

            await setup.setAdapterConfig(config.common, config.native);

            setup.startController(true, (_objects, _states) => {
                objects = _objects;
                states = _states;
                _done();
            });
        });
    });

    it('serial-gps: Check if connected', done => {
        sendDataToImitateConnection();
        checkConnection(() => {
            clearInterval(interval);
            interval = null;
            done();
        });
    }).timeout(10000);

    it('serial-gps: It must see position and other values', async () => {
        const data = readFileSync(`${__dirname}/data.txt`).toString().split('\n');
        const sock = createSocket('udp4');
        for (const line of data) {
            await new Promise((resolve, reject) => {
                const buf = Buffer.from(`${line}\n`, 'ascii');

                sock.send(buf, 0, buf.length, 50547, '127.0.0.1', err => err ? reject(err) : resolve());

                sock.on('error', (err) => reject(err));
            });
        }
        sock.close();
        // The adapter processes the datagrams asynchronously: wait until the last position of data.txt
        // (4331.6610,N,01557.8418,E) arrived, an older one or the default 0 means it is not through yet
        await waitForValue('serial-gps.0.gps.latitude', 43.527683);
        await waitForValue('serial-gps.0.gps.longitude', 15.96403);
        await waitForValue('serial-gps.0.gps.speed_knots', 0.12);
        await waitForValue('serial-gps.0.gps.course', 251.08);
    }).timeout(15000);


    after('serial-gps Server: Stop js-controller', function (_done) {
        // let FUNCTION and not => here
        this.timeout(5000);
        setup.stopController(() => _done());
    });
});
