export type Role = 'cfo' | 'executive' | 'hq_accounting' | 'cinema_accounting';
export interface User { id: string; name: string; role: Role; cinemas?: string[] }
export interface Cinema { id: string; name: string }
export interface Org { name: string; cinemas: Cinema[]; users: User[]; holidays: string[]; makeupWorkdays: string[] }
export interface StepDef { id: string; offset: number; name: string; ownerRole: string; dependsOn: string[] }
export interface CloseCalendar { steps: StepDef[] }

export type StepStatus = 'not_started' | 'in_progress' | 'blocked' | 'done';
export interface StepState { status: StepStatus; doneOn?: string; note?: string; updatedBy?: string; updatedAt?: string }
/** One month-end close. `d0` is the last working day of the month (ISO date). */
export interface Period { period: string; d0: string; openedBy: string; openedAt: string; closedOn?: string; cells: Record<string, Record<string, StepState>> }

export type Light = 'green' | 'yellow' | 'red' | 'grey';
export interface Cell { cinemaId: string; stepId: string; due: string; status: StepStatus; light: Light; daysLate: number; doneOn?: string; note?: string; blockedBy: string[] }
