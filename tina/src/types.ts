export type Role = 'principal' | 'admin_staff' | 'teacher';
export interface User { id: string; name: string; role: Role }
export interface Org { name: string; users: User[]; holidays: string[]; makeupWorkdays: string[] }
