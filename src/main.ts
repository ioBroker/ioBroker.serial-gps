import { type Socket, createSocket } from 'node:dgram';
import { SerialPort } from 'serialport';
import { Adapter, type AdapterOptions } from '@iobroker/adapter-core'; // Get common adapter utils
import type { SerialGpsAdapterConfig } from './types';
import { freeUsedResource, registerUsedResource, reportResourceConflict } from './lib/usedResources';

function verifyChecksum(sentence: string): boolean {
    const asterisk = sentence.indexOf('*');
    if (asterisk === -1) {
        return true;
    } // no checksum present -> accept
    const payload = sentence.substring(0, asterisk);
    const chkStr = sentence.substring(asterisk + 1).trim();
    let chk = 0;
    for (let i = 0; i < payload.length; i++) {
        chk ^= payload.charCodeAt(i);
    }
    const hex = chk.toString(16).toUpperCase().padStart(2, '0');
    return hex === chkStr.toUpperCase();
}

function nmeaToDecimal(coord: string, hemi: string): number | null {
    if (!coord) {
        return null;
    }

    const dot = coord.indexOf('.');
    if (dot === -1) {
        return null;
    } // kein Dezimalpunkt -> ungültig

    // für N/S sind die Grad 2 Stellen, für E/W 3 Stellen
    const degLen = hemi === 'N' || hemi === 'S' ? 2 : 3;

    if (coord.length <= degLen) {
        return null;
    } // nicht genug Zeichen

    const degStr = coord.substring(0, degLen);
    const minStr = coord.substring(degLen); // enthält Minuten + Dezimalteil

    const deg = parseInt(degStr, 10);
    const min = parseFloat(minStr);

    if (isNaN(deg) || isNaN(min)) {
        return null;
    }

    let val = deg + min / 60;
    if (hemi === 'S' || hemi === 'W') {
        val = -val;
    }
    return val;
}

function parseNmeaDateTime(timeStr?: string, dateStr?: string): number | null {
    if (!timeStr) {
        return null;
    }
    // timeStr: hhmmss[.sss], dateStr: ddmmyy
    const hh = parseInt(timeStr.slice(0, 2) || '0', 10);
    const mm = parseInt(timeStr.slice(2, 4) || '0', 10);
    const secFloat = parseFloat(timeStr.slice(4) || '0');
    const ss = Math.floor(secFloat);
    const ms = Math.round((secFloat - ss) * 1000);

    let year = 1970,
        month = 0,
        day = 1;
    if (dateStr && dateStr.length >= 6) {
        day = parseInt(dateStr.slice(0, 2) || '1', 10);
        month = parseInt(dateStr.slice(2, 4) || '1', 10) - 1;
        const yy = parseInt(dateStr.slice(4, 6) || '0', 10);
        year = yy >= 70 ? 1900 + yy : 2000 + yy;
    } else {
        // Kein Datum verfügbar -> verwende heutiges Datum in UTC (nur Uhrzeit sinnvoll)
        const now = new Date();
        year = now.getUTCFullYear();
        month = now.getUTCMonth();
        day = now.getUTCDate();
    }

    return Date.UTC(year, month, day, hh, mm, ss, ms);
}

/** Horizontal distance in meters between two positions (haversine, mean earth radius) */
function distanceMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) * Math.sin(dLon / 2) ** 2;
    return 2 * 6371008.8 * Math.asin(Math.min(1, Math.sqrt(a)));
}

export class SerialGpsAdapter extends Adapter {
    declare config: SerialGpsAdapterConfig;
    private serialPort?: SerialPort;
    /** Port path the live connection currently uses (resolved from config, may differ from config.serialPort in device mode) */
    private currentPath = '';
    private reconnectTimer: ioBroker.Timeout | undefined | null = null;
    private lastStates = new Map<string, { val: any; ts: number }>();
    /** gps.* states are written at most once per this interval (0 = every received value) */
    private updateIntervalMs = 0;
    /** Position states are written only after moving at least this far (0 = off) */
    private minDistance = 0;
    /** Course is written only after changing at least this many degrees (0 = off) */
    private minCourseChange = 0;
    /** Course is written only while moving at least this fast in km/h, a standing receiver reports random directions (0 = off) */
    private minCourseSpeed = 0;
    /** Last position written to the states, base for interval and distance of the next one */
    private lastPosition: { lat: number; lon: number } | null = null;
    private recvBuffer = '';
    /** A loop is taking lines out of `recvBuffer`; a second one would interleave the sentences */
    private parsingBuffer = false;
    private lastDate = ''; // ddmmyy aus letztem RMC, für GGA Zeitkombination
    private udpServer?: Socket;
    /** Live port is closed on purpose (baud rate detection / test running) - do not reconnect */
    private portReleased = false;
    private unloading = false;

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({
            ...options,
            name: 'serial-gps',
            unload: async callback => {
                this.unloading = true;
                if (this.reconnectTimer) {
                    this.clearTimeout(this.reconnectTimer);
                    this.reconnectTimer = null;
                }
                await this.closeUdpServer();
                await this.closePort();
                callback();
            },
            message: async obj => {
                // read all serial ports and give them back to GUI
                if (obj) {
                    switch (obj.command) {
                        case 'list':
                            if (obj.callback) {
                                try {
                                    // read all found serial ports
                                    const ports = await SerialPort.list();
                                    this.log.info(`List of port: ${JSON.stringify(ports)}`);
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        ports.map(item => ({
                                            label: item.path,
                                            value: item.path,
                                        })),
                                        obj.callback,
                                    );
                                } catch (e) {
                                    this.log.error(`Cannot list ports: ${e}`);
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        [{ label: 'Not available', value: '' }],
                                        obj.callback,
                                    );
                                }
                            }

                            break;

                        case 'listDevices':
                            if (obj.callback) {
                                try {
                                    // read all found serial ports and expose them by their stable USB ID
                                    const ports = await SerialPort.list();
                                    const devices = ports
                                        // only USB devices report a vendor ID; plain serial ports cannot be addressed this way
                                        .filter(item => item.vendorId)
                                        .map(item => ({
                                            label: `${item.manufacturer || 'Unknown'} (VID:${item.vendorId} PID:${item.productId || '-'}${item.serialNumber ? ` SN:${item.serialNumber}` : ''}) [${item.path}]`,
                                            value: `${item.vendorId}:${item.productId || ''}:${item.serialNumber || ''}`,
                                        }));
                                    this.log.info(`List of devices: ${JSON.stringify(devices)}`);
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        devices.length ? devices : [{ label: 'No USB devices found', value: '' }],
                                        obj.callback,
                                    );
                                } catch (e) {
                                    this.log.error(`Cannot list devices: ${e}`);
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        [{ label: 'Not available', value: '' }],
                                        obj.callback,
                                    );
                                }
                            }

                            break;

                        case 'detectBaudRate':
                            if (obj.callback) {
                                try {
                                    const baudRate = await this.detectBaudRate(obj.message.serialPort);
                                    if (baudRate) {
                                        this.sendTo(obj.from, obj.command, { native: { baudRate } }, obj.callback);
                                    } else {
                                        this.sendTo(
                                            obj.from,
                                            obj.command,
                                            { error: 'Cannot detect baud rate' },
                                            obj.callback,
                                        );
                                    }
                                } catch {
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        [{ label: 'Not available', value: '' }],
                                        obj.callback,
                                    );
                                }
                            }

                            break;

                        case 'getMapUrl':
                            // "Current position" tab of the settings (iframeSendTo): admin/map.html, served by admin
                            // relative to its own page, so it also works behind a reverse proxy with a path prefix
                            if (obj.callback) {
                                this.sendTo(
                                    obj.from,
                                    obj.command,
                                    `adapter/serial-gps/map.html?instance=${this.instance}`,
                                    obj.callback,
                                );
                            }
                            break;

                        case 'test':
                            if (obj.callback) {
                                try {
                                    const result = await this.test(obj.message.serialPort, obj.message.baudRate);
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        {
                                            result: result ? 'GPS Receiver detected' : 'GPS Receiver not detected',
                                            error: !result ? 'GPS Receiver not detected' : undefined,
                                        },
                                        obj.callback,
                                    );
                                } catch (e) {
                                    this.sendTo(
                                        obj.from,
                                        obj.command,
                                        { error: `Test failed: ${e.message || e}` },
                                        obj.callback,
                                    );
                                }
                            }
                            break;
                    }
                }
            },
            ready: () => this.main(),
        });
    }

    /**
     * Run `fn` with exclusive access to `port`. If the live connection uses the same port,
     * it is closed before and reopened afterward (also if `fn` fails), without auto-reconnect in between.
     */
    private async withPortReleased<T>(port: string, fn: () => Promise<T>): Promise<T> {
        const release = !!port && this.currentPath === port && !this.portReleased;
        if (port) {
            // Name another instance that declared this port, before the test fails to open it
            await reportResourceConflict(this, 'serialPort', { port }, 'the test');
        }
        if (release) {
            this.log.info(`Closing serial port ${port} temporarily for test`);
            this.portReleased = true;
            if (this.reconnectTimer) {
                this.clearTimeout(this.reconnectTimer);
                this.reconnectTimer = null;
            }
            await this.closePort();
        }
        try {
            return await fn();
        } finally {
            if (release) {
                this.portReleased = false;
                if (!this.unloading) {
                    this.log.info(`Reopening serial port after test`);
                    await this.openPort();
                }
            }
        }
    }

    private test(port: string, baudRate: string | number): Promise<boolean> {
        return this.withPortReleased(port, () => this.testPort(port, baudRate));
    }

    private async testPort(port: string, baudRate: number | string): Promise<boolean> {
        this.log.info(`Testing port ${port} with baud rate ${baudRate}`);
        const testPort = new SerialPort({
            path: port,
            baudRate: parseInt(baudRate as string, 10),
            autoOpen: false,
        });
        await new Promise<void>((resolve, reject) => {
            testPort.open(err => {
                if (err) {
                    this.log.error(`Failed to open serial port ${port} at ${baudRate}: ${err.message || err}`);
                    reject(err);
                    return;
                }
                this.log.info(`Serial port opened for testing: ${port} @ ${baudRate}`);
                resolve();
            });
        });

        let receivedData = false;
        let receiveBuffer = '';
        const dataListener = (data: Buffer): void => {
            receiveBuffer += data.toString('utf8');
            this.log.info(`Received data at baud rate ${baudRate}: ${receiveBuffer}`);
            // try to detect specific NMEA sentence starts
            if (
                receiveBuffer.includes('$GPGGA') ||
                receiveBuffer.includes('$GPRMC') ||
                receiveBuffer.includes('$GNGGA') ||
                receiveBuffer.includes('$GNRMC')
            ) {
                receivedData = true;
            }
        };
        testPort.on('data', dataListener);

        // Wait up to 2 seconds for data
        await new Promise<void>(resolve => {
            // No timer while the adapter stops: then there is nothing to wait for
            if (!this.setTimeout(() => resolve(), 2000)) {
                resolve();
            }
        });

        testPort.off('data', dataListener);
        await new Promise<void>(resolve => {
            testPort.close(err => {
                if (err) {
                    this.log.error(`Error closing test port: ${err.message || err}`);
                }
                this.log.info(`Test serial port closed: ${port} @ ${baudRate}`);
                resolve();
            });
        });

        if (receivedData) {
            this.log.info(`Detected baud rate: ${baudRate}`);
            return true;
        }
        return false;
    }

    private detectBaudRate(port: string): Promise<number> {
        return this.withPortReleased(port, async () => {
            const baudRatesToTest = [4800, 9600, 19200, 38400, 57600, 115200];
            for (const baudRate of baudRatesToTest) {
                this.log.info(`Testing baud rate: ${baudRate}`);
                if (await this.testPort(port, baudRate)) {
                    return baudRate;
                }
            }
            this.log.warn(`Could not detect baud rate for port: ${port}`);
            return 0;
        });
    }

    /**
     * Resolve the configured selection into an actual serial port path.
     * In 'device' mode the stable USB ID (vendorId:productId:serialNumber) is looked up in the
     * currently attached ports, so the device keeps working even if the OS assigns a different path.
     */
    private async resolvePort(): Promise<string> {
        if (this.config.selectBy === 'device' && this.config.deviceId) {
            const [vendorId, productId, serialNumber] = this.config.deviceId.split(':');
            try {
                const ports = await SerialPort.list();
                const match = ports.find(
                    item =>
                        (item.vendorId || '').toLowerCase() === (vendorId || '').toLowerCase() &&
                        (item.productId || '').toLowerCase() === (productId || '').toLowerCase() &&
                        // serialNumber is not reported on every system; only match it when we have one
                        (!serialNumber || (item.serialNumber || '') === serialNumber),
                );
                if (match) {
                    this.log.info(`Resolved device "${this.config.deviceId}" to port ${match.path}`);
                    return match.path;
                }
                this.log.warn(`No connected serial port matches device "${this.config.deviceId}"`);
            } catch (e) {
                this.log.error(`Cannot list serial ports: ${(e as Error).message || e}`);
            }
            return '';
        }
        return this.config.serialPort;
    }

    private closePort(): Promise<void> {
        const port = this.serialPort;
        if (port) {
            this.serialPort = undefined;
            return new Promise(resolve => {
                try {
                    if (port.isOpen) {
                        port.close(err => {
                            if (err) {
                                this.log.error(`Error closing serial port: ${err.message || err}`);
                            }
                            this.log.info('Serial port closed');
                            resolve();
                        });
                        return;
                    }
                } catch (e) {
                    this.log.warn(`Error while closing port: ${(e as Error).message || e}`);
                }
                resolve();
            });
        }
        return Promise.resolve();
    }

    private async setStateIfChangedAsync(id: string, value: ioBroker.StateValue): Promise<void> {
        const now = Date.now();
        const prev = this.lastStates.get(id);
        const changed = !prev || value !== prev.val;
        if (!changed && prev && now - prev.ts < 60000) {
            // unchanged and not older than 60s -> skip
            return;
        }
        this.lastStates.set(id, { val: value, ts: now });
        await this.setStateAsync(id, value, true);
    }

    /** Write a gps.* value, but not more often than the configured update interval */
    private async setGpsStateAsync(id: string, value: ioBroker.StateValue): Promise<void> {
        const prev = this.lastStates.get(id);
        if (prev && this.updateIntervalMs && Date.now() - prev.ts < this.updateIntervalMs) {
            // a change within the interval is dropped; the next value after it is written
            return;
        }
        await this.setStateIfChangedAsync(id, value);
    }

    /**
     * Write latitude, longitude, position and latlon together. Besides the update interval, a new
     * position is only taken over after moving at least `minDistance` meters from the last written one,
     * so that the jitter of a standing receiver does not produce updates.
     */
    private async setPositionAsync(lat: number, lon: number): Promise<void> {
        const last = this.lastPosition;
        if (last) {
            // latlon changes with every new position, so its last write is the last position update
            const prev = this.lastStates.get('gps.latlon');
            if (prev && this.updateIntervalMs && Date.now() - prev.ts < this.updateIntervalMs) {
                return;
            }
            if (this.minDistance && distanceMeters(last.lat, last.lon, lat, lon) < this.minDistance) {
                return;
            }
        }
        this.lastPosition = { lat, lon };
        await this.setStateIfChangedAsync('gps.latitude', lat);
        await this.setStateIfChangedAsync('gps.longitude', lon);
        await this.setStateIfChangedAsync('gps.position', `${lon};${lat}`);
        await this.setStateIfChangedAsync('gps.latlon', `${lat};${lon}`);
    }

    /**
     * Write the course only while moving at least `minCourseSpeed` km/h, and only if it turned at least
     * `minCourseChange` degrees from the last written one (359° -> 1° is 2°). When standing, the last direction stays.
     */
    private async setCourseAsync(course: number, speedKmh: number): Promise<void> {
        if (this.minCourseSpeed && speedKmh < this.minCourseSpeed) {
            return;
        }
        const prev = this.lastStates.get('gps.course');
        if (prev && this.minCourseChange) {
            const diff = Math.abs(course - prev.val) % 360;
            if (Math.min(diff, 360 - diff) < this.minCourseChange) {
                return;
            }
        }
        await this.setGpsStateAsync('gps.course', course);
    }

    private async parseData(text: string): Promise<void> {
        // Split by '$' because some devices send multiple sentences in one chunk (sentences start with $)
        const parts = text
            .split('$')
            .map(p => p.trim())
            .filter(p => p.length > 0);

        for (const raw of parts) {
            const sentence = raw.startsWith('$') ? raw : `$${raw}`;
            // remove any trailing characters beyond checksum
            const s = sentence.replace(/\r?\n/g, '').trim();
            if (!s.startsWith('$')) {
                continue;
            }
            const body = s.slice(1); // without leading $
            if (!verifyChecksum(body)) {
                this.log.warn(`NMEA checksum mismatch: ${s}`);
                continue;
            }

            if (this.common?.loglevel === 'debug') {
                console.log(body);
            } else {
                this.log.silly(body);
            }

            const asteriskIdx = body.indexOf('*');
            const payload = asteriskIdx >= 0 ? body.substring(0, asteriskIdx) : body;
            const fields = payload.split(',');
            const type = fields[0];

            try {
                if (type.endsWith('GGA')) {
                    // $--GGA,time,lat,NS,lon,EW,fix,numSat,hdop,alt,altUnit,...
                    const timeStr = fields[1];
                    const lat = nmeaToDecimal(fields[2], fields[3]);
                    const lon = nmeaToDecimal(fields[4], fields[5]);
                    const fix = parseInt(fields[6], 10) || 0;
                    const sats = parseInt(fields[7], 10) || 0;
                    const hdop = parseFloat(fields[8]) || 0;
                    const alt = parseFloat(fields[9]) || 0;
                    if (timeStr) {
                        const ts = parseNmeaDateTime(timeStr, this.lastDate || undefined);
                        if (ts !== null) {
                            await this.setGpsStateAsync('gps.timestamp', ts);
                        }
                    }
                    if (!isNaN(fix)) {
                        await this.setGpsStateAsync('gps.fix_quality', fix);
                    }
                    if (lat !== null && lon !== null) {
                        await this.setPositionAsync(lat, lon);
                        this.log.debug(`GGA parsed: lat=${lat}, lon=${lon}`);
                    }
                    await this.setGpsStateAsync('gps.satellites', sats);
                    await this.setGpsStateAsync('gps.hdop', hdop);
                    await this.setGpsStateAsync('gps.altitude', alt);

                    const connected = fix > 0;
                    await this.setStateIfChangedAsync('info.connection', connected);
                } else if (type.endsWith('RMC')) {
                    // $--RMC,time,status,lat,NS,lon,EW,sog,cog,date,...
                    const timeStr = fields[1];
                    const status = fields[2]; // A=active, V=void
                    const lat = nmeaToDecimal(fields[3], fields[4]);
                    const lon = nmeaToDecimal(fields[5], fields[6]);
                    const speedKnots = parseFloat(fields[7]) || 0;
                    const course = parseFloat(fields[8]) || 0;
                    const dateStr = fields[9]; // ddmmyy

                    // speichere Datum für spätere GGA-Zeiten
                    if (dateStr) {
                        this.lastDate = dateStr;
                        await this.setGpsStateAsync('gps.date', dateStr);
                    }
                    // timestamp (Zeit + Datum)
                    const ts = parseNmeaDateTime(timeStr, dateStr);
                    if (ts !== null) {
                        await this.setGpsStateAsync('gps.timestamp', ts);
                    }
                    if (lat !== null && lon !== null) {
                        await this.setPositionAsync(lat, lon);
                        this.log.debug(`RMC parsed: lat=${lat}, lon=${lon}`);
                    }
                    // convert knots to km/h
                    const speedKmh = +(speedKnots * 1.852).toFixed(2);
                    await this.setGpsStateAsync('gps.speed_knots', speedKnots);
                    await this.setGpsStateAsync('gps.speed_kmh', speedKmh);
                    await this.setCourseAsync(course, speedKmh);

                    const connected = status === 'A';
                    await this.setStateIfChangedAsync('info.connection', connected);
                } else if (type.endsWith('GSA')) {
                    // $--GSA,mode,fixType,SV1,...,SV12,pdop,hdop,vdop
                    const fixMode = fields[2] || '';
                    const pdop = parseFloat(fields[15]) || 0;
                    const hdop = parseFloat(fields[16]) || 0;
                    const vdop = parseFloat(fields[17]) || 0;

                    // fix_mode: '2' -> "2D", '3' -> "3D", sonst original
                    const fixModeLabel = fixMode === '2' ? '2D' : fixMode === '3' ? '3D' : fixMode;

                    await this.setGpsStateAsync('gps.fix_mode', fixModeLabel);
                    await this.setGpsStateAsync('gps.pdop', pdop);
                    // hdop wird ggf. bereits durch GGA gesetzt; trotzdem aktualisieren ist ok
                    await this.setGpsStateAsync('gps.hdop', hdop);
                    await this.setGpsStateAsync('gps.vdop', vdop);
                } else {
                    // other sentence types can be handled if needed
                    this.log.silly(`Unhandled NMEA sentence: ${type}`);
                }
            } catch (e) {
                this.log.error(`Error parsing NMEA sentence ${s}: ${(e as Error).message}`);
            }
        }
    }

    /**
     * Append a chunk and parse the complete lines in the order they arrived. The chunk is appended
     * synchronously; while a previous call is still parsing, that call also takes the new lines, so
     * a later position can never be written before an earlier one.
     */
    private async processReceivedData(data: Buffer): Promise<void> {
        this.recvBuffer += data.toString('utf8');
        if (this.parsingBuffer) {
            return;
        }
        this.parsingBuffer = true;
        try {
            let idx = this.recvBuffer.indexOf('\n');
            // process complete lines only (lines end with `\n`)
            while (idx !== -1) {
                const line = this.recvBuffer.slice(0, idx + 1); // include newline
                this.recvBuffer = this.recvBuffer.slice(idx + 1);
                try {
                    await this.parseData(line);
                } catch (e) {
                    this.log.error(`Error processing serial data: ${(e as Error).message || e}`);
                }
                idx = this.recvBuffer.indexOf('\n');
            }
        } finally {
            this.parsingBuffer = false;
        }
    }

    private scheduleReconnect(): void {
        if (this.portReleased || this.unloading) {
            return;
        }
        this.reconnectTimer ||= this.setTimeout(() => {
            this.reconnectTimer = null;
            this.log.info(`Reconnecting to serial port: ${this.currentPath || this.config.deviceId}`);
            this.openPort().catch((err: Error) => this.log.warn(`Error opening serial port: ${err.message || err}`));
        }, 5000);
    }

    private async openPort(): Promise<void> {
        // Close existing port if open
        await this.closePort();

        // Resolve the selection (fixed port or stable USB device ID) into an actual port path
        this.currentPath = await this.resolvePort();
        if (!this.currentPath) {
            await this.setStateIfChangedAsync('info.connection', false);
            // device not attached (yet) -> retry later, it may appear after a reconnect
            this.scheduleReconnect();
            return;
        }

        // The path may change between reconnects in 'device' mode, so the handlers below keep their own copy
        const usedSerialPort = {
            port: this.currentPath,
            baudRate: parseInt(this.config.baudRate as string, 10) || 9600,
        };

        // Who else declared this port? Asked before it is opened - afterwards the operating
        // system has decided it, and the error does not name the other instance
        await reportResourceConflict(this, 'serialPort', usedSerialPort, 'the GPS receiver');

        try {
            this.serialPort = new SerialPort({
                path: usedSerialPort.port,
                baudRate: usedSerialPort.baudRate,
                autoOpen: false,
            });

            this.serialPort.open(err => {
                if (err) {
                    this.log.error(`Failed to open serial port ${this.currentPath}: ${err.message || err}`);
                    this.setStateIfChangedAsync('info.connection', false).catch(() => {});
                    this.scheduleReconnect();
                    return;
                }
                this.log.info(`Serial port opened: ${this.currentPath} @ ${this.config.baudRate}`);
                // Reported only now: a port that could not be opened is not held by this instance
                void registerUsedResource(this, 'serialPort', usedSerialPort);
            });

            this.serialPort.on('data', async (data: Buffer): Promise<void> => {
                if (this.reconnectTimer) {
                    this.clearTimeout(this.reconnectTimer);
                    this.reconnectTimer = null;
                }
                await this.processReceivedData(data);
            });

            this.serialPort.on('error', async (err: Error): Promise<void> => {
                this.log.error(`Serial port error (${this.currentPath}): ${err.message || err}`);
                await this.setStateIfChangedAsync('info.connection', false);
                this.scheduleReconnect();
            });

            this.serialPort.on('close', async (): Promise<void> => {
                this.log.info(`Serial port closed: ${this.currentPath}`);
                if (!this.unloading) {
                    // Free again until the reconnect gets the port back. Not on unload: the host
                    // marks the entries of a stopped instance as no longer held by itself
                    void freeUsedResource(this, 'serialPort', { port: usedSerialPort.port });
                }
                await this.setStateIfChangedAsync('info.connection', false);
                this.scheduleReconnect();
            });
        } catch (error) {
            // Cannot open port
            this.log.error(`Error parsing serial port: ${error.message || error}`);
            await this.setStateIfChangedAsync('info.connection', false);
            this.scheduleReconnect();
        }
    }

    private async openUdpServer(port: number = 50547): Promise<void> {
        // Who else declared this port? Asked before binding - afterwards the bind error does not name the other instance
        await reportResourceConflict(this, 'udpPort', { port }, 'the test server');

        try {
            const sock = createSocket('udp4');

            sock.on('message', async (data: Buffer): Promise<void> => {
                // Pushed to the handler first: it appends synchronously, so the datagrams keep their order
                const processing = this.processReceivedData(Buffer.from(`${data.toString()}\n`));
                await this.setStateIfChangedAsync('info.connection', true);
                await processing;
            });

            sock.on('error', (err: Error) => this.log.error(`UDP server error: ${err.message || err}`));

            sock.on('listening', () => {
                const address = sock.address();
                this.log.debug(
                    `UDP server listening on ${typeof address === 'string' ? address : `${address.address}:${address.port} for test purposes`}`,
                );
                // Reported only now: a port that could not be bound is not held by this instance.
                // Not freed on close: the socket only closes on unload, and the host handles stopped instances
                void registerUsedResource(this, 'udpPort', {
                    port: address.port,
                    bind: address.address,
                    family: address.family === 'IPv6' ? 6 : 4,
                });
            });

            sock.bind(port);
            this.udpServer = sock;
        } catch (e) {
            this.log.error(`Failed to start UDP server: ${(e as Error).message || e}`);
        }
    }

    private closeUdpServer(): Promise<void> {
        if (!this.udpServer) {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            try {
                this.udpServer!.close(() => {
                    this.log.info('UDP server closed');
                    this.udpServer = undefined;
                    resolve();
                });
            } catch (e) {
                this.log.warn(`Error closing UDP server: ${(e as Error).message || e}`);
                this.udpServer = undefined;
                resolve();
            }
        });
    }

    async main(): Promise<void> {
        await this.setStateAsync('info.connection', false, true);

        this.updateIntervalMs = Math.max(0, parseFloat(this.config.updateInterval as string) || 0) * 1000;
        this.minDistance = Math.max(0, parseFloat(this.config.minDistance as string) || 0);
        this.minCourseChange = Math.max(0, parseFloat(this.config.minCourseChange as string) || 0);
        this.minCourseSpeed = Math.max(0, parseFloat(this.config.minCourseSpeed as string) || 0);
        if (this.updateIntervalMs || this.minDistance || this.minCourseChange || this.minCourseSpeed) {
            this.log.info(
                `GPS values are updated at most every ${this.updateIntervalMs / 1000}s, position after moving at least ${this.minDistance}m, course after turning at least ${this.minCourseChange}° and from ${this.minCourseSpeed}km/h`,
            );
        }

        if (this.config.test) {
            // Open UDP port 50547 for test purposes
            await this.openUdpServer(50547);
        }

        this.openPort().catch((err: Error) => this.log.error(`Error opening serial port: ${err.message || err}`));
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new SerialGpsAdapter(options);
} else {
    // otherwise start the instance directly
    (() => new SerialGpsAdapter())();
}
