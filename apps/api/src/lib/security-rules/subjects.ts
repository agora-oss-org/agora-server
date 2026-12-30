// What a flag is about. Every IP-keyed rule filters, groups and names its subject through the three IP
// helpers here, so how an address becomes a subject is decided in one place.
import { sql, type SQL } from "drizzle-orm";
import type { Subject } from "./types.js";

/** Rows whose address can be a subject. Applied in SQL so that skipped rows never use up the limit. */
export const isSubjectIp = (ip: SQL): SQL => sql`${ip} is not null`;

/** The text rows are grouped by; its value goes to `ipSubject`. */
export const ipGroupExpr = (ip: SQL): SQL => sql`host(${ip})`;

export const ipSubject = (ip: string): Subject => ({ subjectType: "ip", subjectValue: ip });

export const profileSubject = (id: string): Subject => ({ subjectType: "profile", subjectValue: id });
export const emailSubject = (email: string): Subject => ({ subjectType: "email", subjectValue: email });
export const emailDomainSubject = (domain: string): Subject => ({ subjectType: "email_domain", subjectValue: domain });
