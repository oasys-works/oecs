/***
 * Access domains. A term for state that a plugin owns, which a system declares
 * like a component.
 *
 * A plugin makes one and calls it in its own methods. `access_check.ts` holds the
 * check, and `access_domain_types.ts` the type.
 ***/

import { DEV } from "../../dev_flag";
import { accessCheck } from "./access_check";
import type { AccessDomain } from "./access_domain_types";
export type { AccessDomain } from "./access_domain_types";

/** Make an access domain. Cold. */
// contract: ACCESS-8
export function accessDomain(name: string): AccessDomain {
	const domain: AccessDomain = Object.freeze({
		name,
		assertRead(): void {
			if (DEV) accessCheck.assertDomainRead(domain);
		},
		assertWrite(): void {
			if (DEV) accessCheck.assertDomainWrite(domain);
		}
	});
	return domain;
}
