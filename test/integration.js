'use strict';

const path = require('node:path');
const { readFileSync } = require('node:fs');
const { createSocket } = require('node:dgram');
const { tests } = require('@iobroker/testing');

/** UDP test server of the adapter, opened only with `native.test = true` */
const UDP_PORT = 50547;

/** A GGA sentence with a fix, used to wait until the UDP test server listens */
const CONNECT_SENTENCE = 'GNGGA,191721.000,4331.6629,N,01557.8394,E,2,18,0.70,-4.7,M,40.9,M,,*5F';

function sendLines(lines) {
    return new Promise((resolve, reject) => {
        const sock = createSocket('udp4');
        sock.on('error', err => {
            sock.close();
            reject(err);
        });
        let index = 0;
        const sendNext = () => {
            if (index >= lines.length) {
                sock.close();
                resolve();
                return;
            }
            const buf = Buffer.from(`${lines[index++]}\n`, 'ascii');
            sock.send(buf, 0, buf.length, UDP_PORT, '127.0.0.1', err => (err ? reject(err) : sendNext()));
        };
        sendNext();
    });
}

async function getValue(harness, id) {
    const state = await harness.states.getStateAsync(id);
    return state?.val;
}

/** The adapter writes asynchronously: wait until the state has the expected value */
async function waitForValue(harness, id, expected, timeoutMs = 10000) {
    const until = Date.now() + timeoutMs;
    let val;
    do {
        val = await getValue(harness, id);
        if (typeof val === 'number' && Math.abs(val - expected) < 0.000001) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 200));
    } while (Date.now() < until);
    throw new Error(`State ${id} expected to be ${expected} but found ${val}`);
}

// Run the default integration tests (the adapter starts) and the parser tests below.
// See https://github.com/ioBroker/testing for a detailed explanation and further options
tests.integration(path.join(__dirname, '..'), {
    defineAdditionalTests({ suite }) {
        suite('NMEA parser (UDP test server)', getHarness => {
            let harness;

            before(async function () {
                this.timeout(60000);
                harness = getHarness();
                await harness.changeAdapterConfig('serial-gps', { native: { test: true } });
                await harness.startAdapterAndWait();
            });

            it('receives data on the UDP test server', async function () {
                // The server listens only after the used-resource query of js-controller, which may time out first
                this.timeout(30000);
                const until = Date.now() + 25000;
                while (Date.now() < until) {
                    await sendLines([CONNECT_SENTENCE]);
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    if ((await getValue(harness, 'serial-gps.0.info.connection')) === true) {
                        return;
                    }
                }
                throw new Error('info.connection did not become true');
            });

            it('must see position, speed and course', async function () {
                this.timeout(15000);
                const lines = readFileSync(path.join(__dirname, 'data.txt'), 'ascii')
                    .split('\n')
                    .map(line => line.trim())
                    .filter(Boolean);
                await sendLines(lines);
                // The last position of data.txt (4331.6610,N,01557.8418,E), an older one or the
                // default 0 means the adapter is not through yet
                await waitForValue(harness, 'serial-gps.0.gps.latitude', 43.527683);
                await waitForValue(harness, 'serial-gps.0.gps.longitude', 15.96403);
                await waitForValue(harness, 'serial-gps.0.gps.speed_knots', 0.12);
                await waitForValue(harness, 'serial-gps.0.gps.speed_kmh', 0.22);
                await waitForValue(harness, 'serial-gps.0.gps.course', 251.08);
                await waitForValue(harness, 'serial-gps.0.gps.satellites', 27);
            });
        });
    },
});
