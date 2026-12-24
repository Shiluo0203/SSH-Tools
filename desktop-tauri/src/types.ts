export interface Host {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  authType: string;
  groupId: number | null;
  jumpChain: string;
  routes?: string;
  notes: string;
  startupCommands?: string;
}

export interface HostRoute {
  name: string;
  host: string;
  port: number;
  jumpChain: number[];
}

export interface Group {
  id: number;
  name: string;
}

export interface MqttBroker {
  id: number;
  name: string;
  host: string;
  port: number;
  username: string;
  notes: string;
}

export interface AuditRow {
  id: number;
  ts: string;
  category: string;
  target: string;
  message: string;
}

export interface Session {
  id: string;
  title: string;
  kind: "ssh" | "mqtt";
  hostId?: number;
  brokerId?: number;
  password?: string | null;
  copyNo?: number;
  tabs: string[];
  activeTab: string;
}
