/**
 * `isa.assay.xlsx` from and to bytes, through ARCtrl, without touching the file system.
 *
 * Writing a workbook back keeps exactly what ARCtrl's model holds: tables, headers, cells and the
 * assay metadata. Anything else a person may have added in a spreadsheet program (formatting,
 * column widths, comments, extra sheets, merged cells, validations) is dropped, and an older
 * metadata sheet is rewritten in ARCtrl's current layout. That is deliberate (decided 2026-12-17,
 * ADR 0007 open question 6): an ARC's content is what its model describes, so MIRA writes
 * workbooks the way ARCtrl and ARCitect do, without checking for or refusing other content.
 */
import { XlsxController, type ArcAssay } from '@nfdi4plants/arctrl';
import { Xlsx } from '@nfdi4plants/arctrl/fable_modules/FsSpreadsheet.Js.7.0.1/Xlsx.fs';

export async function readAssayWorkbook(bytes: Uint8Array): Promise<ArcAssay> {
	return XlsxController.Assay.fromFsWorkbook(await Xlsx.fromXlsxBytes(bytes));
}

export async function writeAssayWorkbook(assay: ArcAssay): Promise<Uint8Array> {
	return new Uint8Array(await Xlsx.toXlsxBytes(XlsxController.Assay.toFsWorkbook(assay)));
}
