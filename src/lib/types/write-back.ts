/** The write-back panel of the ARC page (docs/write-back-plan.md W4). Never carries the secret. */
export interface WriteBackPanel {
	enabled: boolean;
	/** The ARC has a staging row; a credential needs one (it belongs to an imported ARC). */
	imported: boolean;
	/** Shows the form. The actions check the role again, with the user's own login and its effective role. */
	canManage: boolean;
	credential: {
		kind: 'project_service_account';
		botUsername: string;
		botName: string | null;
		expiresAt: string;
		createdAt: string;
		validatedAt: string | null;
		lastError: string | null;
	} | null;
	state: 'ready' | 'not-ready' | 'unavailable';
	message: string | null;
	fix: string | null;
	warning: string | null;
	branch: string | null;
	expiresInDays: number | null;
	/** Data files MIRA stopped writing to because a commit left them outside Git LFS (W7). */
	blockedFiles: { path: string; commit: string; reason: string; at: string; fix: string }[];
}
