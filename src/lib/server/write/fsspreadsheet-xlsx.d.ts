// FsSpreadsheet.Js, bundled inside @nfdi4plants/arctrl, ships its Xlsx module without type
// declarations. Only the two functions assay-workbook.ts uses are declared. The path carries
// FsSpreadsheet's version: an ARCtrl upgrade that moves it fails the build, not at run time.
declare module '@nfdi4plants/arctrl/fable_modules/FsSpreadsheet.Js.7.0.1/Xlsx.fs' {
	import type { XlsxController } from '@nfdi4plants/arctrl';

	type FsWorkbook = Parameters<typeof XlsxController.Assay.fromFsWorkbook>[0];

	export class Xlsx {
		/** Copies `bytes` before reading, so a view on a pooled Node Buffer is safe. */
		static fromXlsxBytes(bytes: Uint8Array): Promise<FsWorkbook>;
		static toXlsxBytes(workbook: FsWorkbook): Promise<Uint8Array>;
	}
}
