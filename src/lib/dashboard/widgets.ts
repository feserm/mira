/** The dashboard's widgets as plain data, shared by the server (`document.ts`, `+page.server.ts`) and the
 *  browser (the grid and the add menu). No component imports here: the page keeps its own type → component
 *  map. Sizes are in grid cells: 12 columns, rows of 112 px (ADR 0006). */

export const GRID_COLUMNS = 12;
/** The tallest a tile may be, in rows. */
export const MAX_H = 12;
/** The most tiles a dashboard may hold. */
export const MAX_ITEMS = 20;

export const WIDGET_TYPES = [
	'RequestChart',
	'ServerStats',
	'ResponseTimes',
	'EndpointPopularity',
	'ActiveServers',
	'UserStats'
] as const;
export type WidgetType = (typeof WIDGET_TYPES)[number];

export type WidgetDefinition = {
	type: WidgetType;
	label: string;
	/** Starting size. */
	w: number;
	h: number;
	minW: number;
	minH: number;
	/** Shows data only admins may see: never loaded, stored or offered for anyone else. */
	adminOnly?: true;
	/** Where the widget sits in the default layout; without it, the widget is not in the default. */
	default?: { x: number; y: number };
};

export type DashboardLayoutItem = {
	id: string;
	type: WidgetType;
	x: number;
	y: number;
	w: number;
	h: number;
};

export const widgets: readonly WidgetDefinition[] = [
	{
		type: 'RequestChart',
		label: 'Request chart',
		w: 8,
		h: 3,
		// at 2 rows the plot and the date axis do not fit (checked in the built app, ADR 0006)
		minW: 4,
		minH: 3,
		default: { x: 0, y: 0 }
	},
	{
		type: 'ServerStats',
		label: 'Server stats',
		w: 4,
		h: 3,
		minW: 3,
		minH: 2,
		default: { x: 8, y: 0 }
	},
	{
		type: 'ResponseTimes',
		label: 'Response times',
		w: 6,
		h: 3,
		minW: 4,
		minH: 2,
		default: { x: 0, y: 3 }
	},
	{
		type: 'EndpointPopularity',
		label: 'Endpoint popularity',
		w: 6,
		h: 3,
		minW: 3,
		minH: 2,
		default: { x: 6, y: 3 }
	},
	// the two tables: the narrowest that still shows every column at 768 px, the narrowest width with the
	// grid (measured in the built app, ADR 0006)
	{ type: 'ActiveServers', label: 'Active servers', w: 7, h: 3, minW: 7, minH: 2 },
	// last in the default, so that without it the layout has no hole
	{
		type: 'UserStats',
		label: 'User stats',
		w: 6,
		h: 3,
		minW: 6,
		minH: 2,
		adminOnly: true,
		default: { x: 0, y: 6 }
	}
];

const byType = new Map(widgets.map((widget) => [widget.type, widget]));

export const isWidgetType = (value: unknown): value is WidgetType =>
	typeof value === 'string' && byType.has(value as WidgetType);

export const widget = (type: WidgetType): WidgetDefinition => byType.get(type)!;

/** The widgets this viewer may add. */
export const availableWidgets = (admin: boolean) =>
	widgets.filter((widget) => admin || !widget.adminOnly);

export const defaultLayout = (admin: boolean): DashboardLayoutItem[] =>
	availableWidgets(admin).flatMap(({ type, w, h, default: at }) =>
		at ? [{ id: `default-${type}`, type, x: at.x, y: at.y, w, h }] : []
	);
