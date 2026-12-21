import type {
	ontology,
	trait,
	method,
	scale,
	observationVariable,
	studyObservationVariable,
	observationUnit,
	observation,
	image,
	observationImage,
	event,
	eventObservationUnit
} from '$lib/server/db/schema/brapi/phenotyping';
import type { ExternalReference, AdditionalInfo, GeoJSON } from './common';

export interface ScaleValidValueCategory {
	label?: string;
	value?: string;
}

export interface ScaleValidValues {
	categories?: ScaleValidValueCategory[];
	minimumValue?: string;
	maximumValue?: string;
	scaleDbId?: string;
	scaleName?: string;
	scalePUI?: string;
}

/** Shared shape of `ObservationUnitLevel` and `ObservationUnitLevelRelationship`. */
export interface ObservationUnitLevelInfo {
	levelName?: string;
	levelOrder?: number;
	levelCode?: string;
}

export type PositionCoordinateType =
	| 'LONGITUDE'
	| 'LATITUDE'
	| 'PLANTED_ROW'
	| 'PLANTED_INDIVIDUAL'
	| 'GRID_ROW'
	| 'GRID_COL'
	| 'MEASURED_ROW'
	| 'MEASURED_COL';

export interface ObservationUnitPosition {
	observationLevel?: ObservationUnitLevelInfo;
	observationLevelRelationships?: ObservationUnitLevelInfo[];
	entryType?: 'CHECK' | 'TEST' | 'FILLER';
	positionCoordinateX?: string;
	positionCoordinateXType?: PositionCoordinateType;
	positionCoordinateY?: string;
	positionCoordinateYType?: PositionCoordinateType;
	geoCoordinates?: GeoJSON;
}

export interface ObservationTreatment {
	factor?: string;
	modality?: string;
}

/** BrAPI wire-format ObservationUnit, as returned by GET /observationunits. */
export interface BrapiObservationUnit {
	observationUnitDbId: string;
	observationUnitName?: string | null;
	observationUnitPUI?: string | null;
	crossDbId?: string | null;
	crossName?: string | null;
	germplasmDbId?: string | null;
	germplasmName?: string | null;
	locationDbId?: string | null;
	locationName?: string | null;
	observationUnitPosition?: ObservationUnitPosition | null;
	programDbId?: string | null;
	programName?: string | null;
	seedLotDbId?: string | null;
	seedLotName?: string | null;
	studyDbId?: string | null;
	studyName?: string | null;
	treatments: ObservationTreatment[];
	trialDbId?: string | null;
	trialName?: string | null;
	externalReferences: ExternalReference[];
	additionalInfo: AdditionalInfo;
	/** Only with `includeObservations`. */
	observations?: BrapiObservation[];
}

/** BrAPI wire-format Trait, Method and Scale, as nested in an ObservationVariable. */
export interface BrapiTrait {
	traitDbId: string;
	traitName: string;
	traitPUI?: string | null;
	traitDescription?: string | null;
	traitClass?: string | null;
	attribute?: string | null;
	attributePUI?: string | null;
	entity?: string | null;
	entityPUI?: string | null;
	mainAbbreviation?: string | null;
	alternativeAbbreviations?: string[] | null;
	status?: string | null;
	synonyms?: string[] | null;
	externalReferences: ExternalReference[];
	additionalInfo: AdditionalInfo;
}

export interface BrapiMethod {
	methodDbId: string;
	methodName: string;
	methodPUI?: string | null;
	methodClass?: string | null;
	description?: string | null;
	formula?: string | null;
	bibliographicalReference?: string | null;
	externalReferences: ExternalReference[];
	additionalInfo: AdditionalInfo;
}

export interface BrapiScale {
	scaleDbId: string;
	scaleName: string;
	scalePUI?: string | null;
	dataType?: string | null;
	decimalPlaces?: number | null;
	units?: string | null;
	validValues?: ScaleValidValues | null;
	externalReferences: ExternalReference[];
	additionalInfo: AdditionalInfo;
}

/** BrAPI wire-format ObservationVariable, as returned by GET /variables. */
export interface BrapiObservationVariable {
	observationVariableDbId: string;
	observationVariableName: string;
	observationVariablePUI?: string | null;
	commonCropName?: string | null;
	contextOfUse?: string[] | null;
	defaultValue?: string | null;
	documentationURL?: string | null;
	growthStage?: string | null;
	institution?: string | null;
	language?: string | null;
	scientist?: string | null;
	status?: string | null;
	submissionTimestamp?: string | null;
	synonyms?: string[] | null;
	trait: BrapiTrait;
	method: BrapiMethod;
	scale: BrapiScale;
	externalReferences: ExternalReference[];
	additionalInfo: AdditionalInfo;
}

/** BrAPI wire-format Observation, as returned by GET /observations. */
export interface BrapiObservation {
	observationDbId: string;
	observationTimeStamp?: string | null;
	observationUnitDbId?: string | null;
	observationUnitName?: string | null;
	observationVariableDbId?: string | null;
	observationVariableName?: string | null;
	germplasmDbId?: string | null;
	germplasmName?: string | null;
	studyDbId?: string | null;
	collector?: string | null;
	uploadedBy?: string | null;
	value?: string | null;
	geoCoordinates?: GeoJSON | null;
	season?: { seasonDbId: string; seasonName?: string | null; year?: number | null } | null;
	externalReferences: ExternalReference[];
	additionalInfo: AdditionalInfo;
}

export interface EventDateRange {
	discreteDates?: string[];
	startDate?: string;
	endDate?: string;
}

export interface EventParameter {
	name?: string;
	code?: string;
	units?: string;
	value?: string;
	/** One value per entry in the parent Event's `discreteDates`, in the same order. */
	valuesByDate?: string[];
	description?: string;
	valueDescription?: string;
}

export type Ontology = typeof ontology.$inferSelect;
export type NewOntology = typeof ontology.$inferInsert;

export type Trait = typeof trait.$inferSelect;
export type NewTrait = typeof trait.$inferInsert;

export type Method = typeof method.$inferSelect;
export type NewMethod = typeof method.$inferInsert;

export type Scale = typeof scale.$inferSelect;
export type NewScale = typeof scale.$inferInsert;

export type ObservationVariable = typeof observationVariable.$inferSelect;
export type NewObservationVariable = typeof observationVariable.$inferInsert;

export type StudyObservationVariable = typeof studyObservationVariable.$inferSelect;
export type NewStudyObservationVariable = typeof studyObservationVariable.$inferInsert;

export type ObservationUnit = typeof observationUnit.$inferSelect;
export type NewObservationUnit = typeof observationUnit.$inferInsert;

export type Observation = typeof observation.$inferSelect;
export type NewObservation = typeof observation.$inferInsert;

export type Image = typeof image.$inferSelect;
export type NewImage = typeof image.$inferInsert;

export type ObservationImage = typeof observationImage.$inferSelect;
export type NewObservationImage = typeof observationImage.$inferInsert;

// Named `BrapiEvent` (not `Event`) to avoid shadowing the DOM `Event` interface.
export type BrapiEvent = typeof event.$inferSelect;
export type NewBrapiEvent = typeof event.$inferInsert;

export type EventObservationUnit = typeof eventObservationUnit.$inferSelect;
export type NewEventObservationUnit = typeof eventObservationUnit.$inferInsert;
