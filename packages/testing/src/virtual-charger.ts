import type { V16StopReason, V201BootReason, V201Reason, V201TriggerReason } from '@csp/ocpp-protocol';
import type { ManualClock } from './clock.ts';

export type SimVersion = '1.6' | '2.0.1';
export type SimStatus =
  'Available' | 'Preparing' | 'Charging' | 'SuspendedEV' | 'Finishing' | 'Faulted' | 'Unavailable';
export type Fault = { readonly errorCode: string; readonly vendorErrorCode?: string; readonly info?: string };
export type Sample = {
  readonly energyWh: number;
  readonly powerW?: number;
  /** Power.Offered: the most the charger offers the car right now. */
  readonly offeredW?: number;
  readonly voltageV?: number;
  readonly socPercent?: number;
};
/** A stop reason valid in the charger's protocol version (1.6 and 2.0.1 have different lists). */
export type StopReason = V16StopReason | V201Reason;

/** How a virtual charger reaches a CSMS: recorded offline, or a real WebSocket through the gateway. */
export interface ChargerTransport {
  open(): Promise<void>;
  close(code: number, reason: string): Promise<void>;
  /** Resolves to the CALLRESULT payload, or null on CALLERROR or no response. */
  call(messageId: string, action: string, payload: object): Promise<Record<string, unknown> | null>;
}

type OpenTx = { txId: string; seqNo: number; meterWh: number; charging: boolean };

/**
 * A scriptable charging station speaking OCPP 1.6J or 2.0.1. All timestamps come from the
 * simulation clock, and message IDs are deterministic, so a seeded scenario always produces
 * the same frames.
 */
export class VirtualCharger {
  private msg = 0;
  private readonly tx = new Map<number, OpenTx>();
  private readonly lastStatus = new Map<number, string>();

  readonly id: string;
  readonly version: SimVersion;
  readonly clock: ManualClock;
  private readonly transport: ChargerTransport;

  constructor(id: string, version: SimVersion, transport: ChargerTransport, clock: ManualClock) {
    this.id = id;
    this.version = version;
    this.transport = transport;
    this.clock = clock;
  }

  get subprotocol(): string {
    return this.version === '1.6' ? 'ocpp1.6' : 'ocpp2.0.1';
  }

  nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  advance(ms: number): void {
    this.clock.advance(ms);
  }

  private call(action: string, payload: object) {
    this.msg += 1;
    return this.transport.call(`${this.msg}`, action, payload);
  }

  connect(): Promise<void> {
    return this.transport.open();
  }

  disconnect(code = 1000, reason = ''): Promise<void> {
    return this.transport.close(code, reason);
  }

  /**
   * After a boot the station has forgotten what it reported, so 2.0.1 reports every status again.
   * `reason` is sent in 2.0.1 only; 1.6 has no field for it.
   */
  async boot(reason: V201BootReason = 'PowerUp'): Promise<void> {
    this.lastStatus.clear();
    await this.call(
      'BootNotification',
      this.version === '1.6'
        ? { chargePointVendor: 'SimVendor', chargePointModel: 'SimDC-150', firmwareVersion: '1.0.0' }
        : {
            chargingStation: { vendorName: 'SimVendor', model: 'SimDC-150', firmwareVersion: '1.0.0' },
            reason,
          },
    );
  }

  async heartbeat(): Promise<void> {
    await this.call('Heartbeat', {});
  }

  async status(evse: number, status: SimStatus, fault?: Fault): Promise<void> {
    if (this.version === '1.6') {
      await this.call('StatusNotification', {
        connectorId: evse,
        status,
        errorCode: fault?.errorCode ?? 'NoError',
        timestamp: this.nowIso(),
        ...(fault?.vendorErrorCode ? { vendorErrorCode: fault.vendorErrorCode } : {}),
        ...(fault?.info ? { info: fault.info } : {}),
      });
      return;
    }
    const connectorStatus =
      status === 'Faulted' || status === 'Unavailable' || status === 'Available' ? status : 'Occupied';
    if (fault?.vendorErrorCode) {
      await this.call('NotifyEvent', {
        generatedAt: this.nowIso(),
        seqNo: 0,
        eventData: [
          {
            eventId: this.msg + 1,
            timestamp: this.nowIso(),
            trigger: 'Alerting',
            actualValue: fault.errorCode,
            techCode: fault.vendorErrorCode,
            cleared: false,
            eventNotificationType: 'HardWiredNotification',
            component: { name: 'Connector', evse: { id: evse, connectorId: 1 } },
            variable: { name: 'Problem' },
          },
        ],
      });
    }
    if (this.lastStatus.get(evse) === connectorStatus) return; // 2.0.1 reports changes only
    this.lastStatus.set(evse, connectorStatus);
    await this.call('StatusNotification', {
      timestamp: this.nowIso(),
      connectorStatus,
      evseId: evse,
      connectorId: evse === 0 ? 0 : 1,
    });
  }

  /**
   * Returns the authorization status, or 'NoResponse' when the CSMS never answered. `idTokenType` is
   * the 2.0.1 IdToken type (`MacAddress` for a car's own ID); 1.6 has none.
   */
  async authorize(token: string, idTokenType = 'ISO14443'): Promise<string> {
    const r = await this.call(
      'Authorize',
      this.version === '1.6' ? { idTag: token } : { idToken: { idToken: token, type: idTokenType } },
    );
    if (r === null) return 'NoResponse';
    const info = (this.version === '1.6' ? r['idTagInfo'] : r['idTokenInfo']) as
      | { status?: string }
      | undefined;
    return info?.status ?? 'Invalid';
  }

  async startTransaction(
    evse: number,
    token: string,
    meterStartWh: number,
    idTokenType = 'ISO14443',
  ): Promise<{ txId: string; status: string } | null> {
    if (this.version === '1.6') {
      const r = await this.call('StartTransaction', {
        connectorId: evse,
        idTag: token,
        meterStart: Math.round(meterStartWh),
        timestamp: this.nowIso(),
      });
      if (r === null || typeof r['transactionId'] !== 'number') return null;
      const txId = String(r['transactionId']);
      this.tx.set(evse, { txId, seqNo: 0, meterWh: meterStartWh, charging: false });
      return { txId, status: (r['idTagInfo'] as { status?: string } | undefined)?.status ?? 'Invalid' };
    }
    const txId = `${this.id}-T${this.msg + 1}`;
    const r = await this.call('TransactionEvent', {
      eventType: 'Started',
      timestamp: this.nowIso(),
      triggerReason: 'Authorized',
      seqNo: 0,
      transactionInfo: { transactionId: txId, chargingState: 'EVConnected' },
      idToken: { idToken: token, type: idTokenType },
      evse: { id: evse, connectorId: 1 },
      meterValue: [this.meterValue({ energyWh: meterStartWh }, 'Transaction.Begin')],
    });
    this.tx.set(evse, { txId, seqNo: 0, meterWh: meterStartWh, charging: false });
    return { txId, status: (r?.['idTokenInfo'] as { status?: string } | undefined)?.status ?? 'Accepted' };
  }

  private meterValue(s: Sample, context: string) {
    const v16 = this.version === '1.6';
    const sv = (value: number, measurand: string, unit: string, extra: object = {}) =>
      v16
        ? { value: value.toFixed(1), measurand, unit, context, ...extra }
        : { value: Math.round(value * 10) / 10, measurand, context, unitOfMeasure: { unit }, ...extra };
    const sampled = [sv(s.energyWh, 'Energy.Active.Import.Register', 'Wh')];
    if (s.powerW !== undefined) sampled.push(sv(s.powerW, 'Power.Active.Import', 'W'));
    if (s.offeredW !== undefined) sampled.push(sv(s.offeredW, 'Power.Offered', 'W'));
    if (s.voltageV !== undefined) sampled.push(sv(s.voltageV, 'Voltage', 'V', { phase: 'L1-N' }));
    if (s.socPercent !== undefined) sampled.push(sv(s.socPercent, 'SoC', 'Percent'));
    return { timestamp: this.nowIso(), sampledValue: sampled };
  }

  /**
   * `suspended` says who holds charging back when no power flows: the car (2.0.1 `SuspendedEV`,
   * the default) or the charger (`SuspendedEVSE`). 1.6 meter values have no field for it.
   */
  async meter(evse: number, s: Sample, opts: { readonly suspended?: 'EV' | 'EVSE' } = {}): Promise<void> {
    const open = this.tx.get(evse);
    if (this.version === '1.6') {
      await this.call('MeterValues', {
        connectorId: evse,
        ...(open ? { transactionId: Number(open.txId) } : {}),
        meterValue: [this.meterValue(s, 'Sample.Periodic')],
      });
      if (open) open.meterWh = s.energyWh;
      return;
    }
    if (!open) {
      await this.call('MeterValues', { evseId: evse, meterValue: [this.meterValue(s, 'Sample.Periodic')] });
      return;
    }
    open.seqNo += 1;
    const charging = (s.powerW ?? 1) > 0;
    await this.call('TransactionEvent', {
      eventType: 'Updated',
      timestamp: this.nowIso(),
      triggerReason: charging && !open.charging ? 'ChargingStateChanged' : 'MeterValuePeriodic',
      seqNo: open.seqNo,
      transactionInfo: {
        transactionId: open.txId,
        chargingState: charging ? 'Charging' : opts.suspended === 'EVSE' ? 'SuspendedEVSE' : 'SuspendedEV',
      },
      evse: { id: evse, connectorId: 1 },
      meterValue: [this.meterValue(s, 'Sample.Periodic')],
    });
    open.charging = charging;
    open.meterWh = s.energyWh;
  }

  /** Skips `seqNo` values, as a lossy 2.0.1 link would. */
  dropTransactionMessages(evse: number, count: number): void {
    const open = this.tx.get(evse);
    if (open) open.seqNo += count;
  }

  /** `trigger` is the 2.0.1 triggerReason; by default, communication lost on an unplug, else stop authorized. */
  async stopTransaction(
    evse: number,
    meterStopWh: number,
    reason: StopReason = 'Local',
    trigger?: V201TriggerReason,
  ): Promise<void> {
    const open = this.tx.get(evse);
    if (!open) return;
    this.tx.delete(evse);
    if (this.version === '1.6') {
      await this.call('StopTransaction', {
        transactionId: Number(open.txId),
        meterStop: Math.round(meterStopWh),
        timestamp: this.nowIso(),
        reason,
      });
      return;
    }
    await this.call('TransactionEvent', {
      eventType: 'Ended',
      timestamp: this.nowIso(),
      triggerReason: trigger ?? (reason === 'EVDisconnected' ? 'EVCommunicationLost' : 'StopAuthorized'),
      seqNo: open.seqNo + 1,
      transactionInfo: { transactionId: open.txId, chargingState: 'Idle', stoppedReason: reason },
      evse: { id: evse, connectorId: 1 },
      meterValue: [this.meterValue({ energyWh: meterStopWh }, 'Transaction.End')],
    });
  }

  /** Clock-aligned register readings for idle connectors; they keep event time moving. */
  async clockAligned(evse: number, energyWh: number): Promise<void> {
    if (this.version === '1.6') {
      await this.call('MeterValues', {
        connectorId: evse,
        meterValue: [this.meterValue({ energyWh }, 'Sample.Clock')],
      });
    } else {
      await this.call('MeterValues', {
        evseId: evse,
        meterValue: [this.meterValue({ energyWh }, 'Sample.Clock')],
      });
    }
  }
}
