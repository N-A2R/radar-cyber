/**
 * Arrêt borné : une seule échéance (deadline) couvre à la fois la fermeture
 * de l'application HTTP et celle des pools. Sans borne sur la première, une
 * connexion bloquée empêchait `process.exit` pour toujours — le timeout ne
 * protégeait que `closePools()`, atteint seulement après `app.close()`.
 */
export interface ArretBorneOptions {
	/** Budget total (ms) pour `fermerApp` puis `fermerPools`. */
	delaiMs: number;
	fermerApp: () => Promise<unknown>;
	fermerPools: () => Promise<unknown>;
	sortir: (code: number) => void;
	erreurApp?: (e: unknown) => void;
	erreurPools?: (e: unknown) => void;
}

export async function executerArretBorne(code: number, options: ArretBorneOptions): Promise<void> {
	const echeance = Date.now() + options.delaiMs;
	const borne = async <T>(etape: string, action: () => Promise<T>): Promise<T> => {
		const restant = echeance - Date.now();
		if (restant <= 0) throw new Error(`${etape} : délai d'arrêt de ${options.delaiMs} ms dépassé`);
		const promesse = action();
		// Si la borne gagne la course, une rejection tardive de l'action
		// abandonnée ne doit pas devenir un unhandledRejection.
		promesse.catch(() => {});
		const garde = Promise.withResolvers<T>();
		const minuteur = setTimeout(
			() => garde.reject(new Error(`${etape} : délai d'arrêt de ${options.delaiMs} ms dépassé`)),
			restant,
		);
		minuteur.unref?.();
		try {
			return await Promise.race([promesse, garde.promise]);
		} finally {
			clearTimeout(minuteur);
		}
	};
	try {
		await borne("app.close", options.fermerApp);
	} catch (e) {
		options.erreurApp?.(e);
	}
	try {
		await borne("closePools", options.fermerPools);
	} catch (e) {
		options.erreurPools?.(e);
	}
	options.sortir(code);
}
