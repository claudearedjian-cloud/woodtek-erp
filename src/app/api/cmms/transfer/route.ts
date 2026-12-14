import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { db } from "@/db";
import { assets, cmmsSettings, machines, maintenanceLogs, users } from "@/db/schema";
import { authorize } from "@/lib/auth";

const FORMAT = "woodtek-cmms-transfer";
const VERSION = 1;
const MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
const MAX_ASSETS = 5_000;
const MAX_LOGS = 100_000;
const TRANSFER_SETTINGS = ["asset_types", "site_locations", "operation_categories"] as const;

const DEFAULT_SETTINGS: Record<(typeof TRANSFER_SETTINGS)[number], string[]> = {
  asset_types: ["Generators", "CNC Routers", "Edge Banders", "Panel Saws", "Compressors", "Dust Extraction", "HVAC", "Spray & Finish"],
  site_locations: ["Main Plant Bay A", "Power Substation 1", "Substation 2 / Yard", "Assembly Line 3"],
  operation_categories: ["Preventative Maintenance", "Oil & Filter Replacement", "Generators Load Test", "Calibration & Alignment", "Emergency Repair"],
};

function responseError(message: string, status: number) {
  return NextResponse.json({ error: message }, { status });
}

class TransferValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransferValidationError";
  }
}

function validDate(value: unknown, field: string): Date | null {
  if (value === null || value === undefined || value === "") return null;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new TransferValidationError(`Invalid ${field} date in transfer package.`);
  return date;
}

function finiteNumber(value: unknown, fallback: number, minimum = 0): number {
  if (value === null || value === undefined || value === "") return fallback;
  const number = Number(value);
  if (!Number.isFinite(number) || number < minimum || number > 2_147_483_647) throw new TransferValidationError("Transfer package contains an invalid numeric value.");
  return number;
}

function text(value: unknown, fallback = "", maxLength = 10_000): string {
  return String(value ?? fallback).trim().slice(0, maxLength);
}

function packageSettings(value: unknown): Record<string, string[]> {
  const input = value && typeof value === "object" ? value as Record<string, unknown> : {};
  const result: Record<string, string[]> = {};
  for (const key of TRANSFER_SETTINGS) {
    const source = Array.isArray(input[key]) ? input[key] as unknown[] : [];
    result[key] = Array.from(new Set(source.map((item) => text(item, "", 120)).filter(Boolean)));
  }
  return result;
}

export async function GET() {
  const { error: authError } = await authorize("cmms:configure");
  if (authError) return authError;

  try {
    const [allAssets, allLogs, allMachines, allUsers, savedSettings] = await Promise.all([
      db.select().from(assets).orderBy(assets.assetTag),
      db.select().from(maintenanceLogs).orderBy(maintenanceLogs.createdAt),
      db.select({ id: machines.id, code: machines.code }).from(machines),
      db.select({ id: users.id, email: users.email }).from(users),
      db.select().from(cmmsSettings),
    ]);

    const machineCodeById = new Map(allMachines.map((machine) => [machine.id, machine.code]));
    const assetTagById = new Map(allAssets.map((asset) => [asset.id, asset.assetTag]));
    const emailByUserId = new Map(allUsers.map((user) => [user.id, user.email]));
    const settingsByKey = new Map(savedSettings.map((setting) => [setting.settingKey, setting.settingValue]));
    const transferPackage = {
      format: FORMAT,
      version: VERSION,
      exportedAt: new Date().toISOString(),
      assets: allAssets.map((asset) => ({
        assetTag: asset.assetTag,
        name: asset.name,
        brand: asset.brand,
        assetType: asset.assetType,
        site: asset.site,
        linkedMachineCode: asset.machineId ? machineCodeById.get(asset.machineId) ?? null : null,
        runtimeHours: asset.runtimeHours,
        serviceIntervalHours: asset.serviceIntervalHours,
        lastServiceHours: asset.lastServiceHours,
        status: asset.status,
        criticality: asset.criticality,
        serialNumber: asset.serialNumber,
        installedAt: asset.installedAt?.toISOString() ?? null,
        notes: asset.notes,
        series: asset.series,
        productionYear: asset.productionYear,
        imageUrl: asset.imageUrl,
        powerStatus: asset.powerStatus,
        loadOutputPercent: asset.loadOutputPercent,
        fuelReservePercent: asset.fuelReservePercent,
        oilPressureBar: asset.oilPressureBar,
        ratingKva: asset.ratingKva,
        telemetryAt: asset.telemetryAt?.toISOString() ?? null,
      })),
      maintenanceLogs: allLogs.map((log) => ({
        assetTag: assetTagById.get(log.assetId) ?? null,
        eventType: log.eventType,
        description: log.description,
        runtimeAtEvent: log.runtimeAtEvent,
        downtimeMinutes: log.downtimeMinutes,
        partsCost: log.partsCost,
        laborCost: log.laborCost,
        performedByEmail: log.performedById ? emailByUserId.get(log.performedById) ?? null : null,
        resetService: log.resetService,
        checklistJson: log.checklistJson,
        createdAt: log.createdAt.toISOString(),
      })),
      settings: Object.fromEntries(TRANSFER_SETTINGS.map((key) => {
        const value = settingsByKey.get(key);
        return [key, Array.isArray(value) ? value : DEFAULT_SETTINGS[key]];
      })),
    };

    const serialized = JSON.stringify(transferPackage, null, 2);
    if (Buffer.byteLength(serialized, "utf8") > MAX_PACKAGE_BYTES) {
      return responseError("The CMMS transfer package is larger than 50 MB. Export fewer image-heavy assets at a time.", 413);
    }

    return new Response(serialized, {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Disposition": `attachment; filename="woodtek-cmms-transfer-${new Date().toISOString().slice(0, 10)}.json"`,
        "Cache-Control": "private, no-store, max-age=0",
      },
    });
  } catch (error) {
    console.error("CMMS transfer export error:", error);
    return responseError(error instanceof Error ? error.message : "Failed to export CMMS transfer package.", 500);
  }
}

export async function POST(request: Request) {
  const { error: authError } = await authorize("cmms:configure");
  if (authError) return authError;

  const contentLength = Number(request.headers.get("content-length") ?? 0);
  if (contentLength > MAX_PACKAGE_BYTES) return responseError("Transfer package exceeds the 50 MB limit.", 413);

  try {
    const raw = await request.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_PACKAGE_BYTES) return responseError("Transfer package exceeds the 50 MB limit.", 413);

    let incoming: any;
    try {
      incoming = JSON.parse(raw);
    } catch {
      return responseError("The selected file is not valid JSON.", 400);
    }
    if (!incoming || incoming.format !== FORMAT || incoming.version !== VERSION || !Array.isArray(incoming.assets) || !Array.isArray(incoming.maintenanceLogs)) {
      return responseError("This is not a supported Woodtek CMMS transfer package.", 400);
    }
    if (incoming.assets.length > MAX_ASSETS || incoming.maintenanceLogs.length > MAX_LOGS) {
      return responseError(`Transfer packages are limited to ${MAX_ASSETS} assets and ${MAX_LOGS} maintenance logs.`, 413);
    }

    const preparedAssets: any[] = incoming.assets.map((source: any) => {
      const assetTag = text(source?.assetTag, "", 120).toUpperCase();
      const name = text(source?.name, "", 240);
      if (!assetTag || !name) throw new TransferValidationError("Every asset must include an asset tag and name.");
      if (source.imageUrl && String(source.imageUrl).length > 4_000_000) throw new TransferValidationError(`Image for ${assetTag} exceeds the 4 MB per-asset limit.`);
      return {
        assetTag,
        name,
        brand: text(source.brand, "Generic", 160) || "Generic",
        assetType: text(source.assetType, "Generators", 120) || "Generators",
        site: text(source.site, "Main Plant Bay A", 240) || "Main Plant Bay A",
        linkedMachineCode: text(source.linkedMachineCode, "", 80).toUpperCase() || null,
        runtimeHours: Math.round(finiteNumber(source.runtimeHours, 0)),
        serviceIntervalHours: Math.max(1, Math.round(finiteNumber(source.serviceIntervalHours, 500, 1))),
        lastServiceHours: Math.round(finiteNumber(source.lastServiceHours, 0)),
        status: text(source.status, "Operational", 80) || "Operational",
        criticality: text(source.criticality, "Medium", 40) || "Medium",
        serialNumber: text(source.serialNumber, "", 160) || null,
        installedAt: validDate(source.installedAt, `installedAt for ${assetTag}`),
        notes: text(source.notes, "", 20_000) || null,
        series: text(source.series, "", 240) || null,
        productionYear: source.productionYear === null || source.productionYear === undefined || source.productionYear === "" ? null : Math.min(2100, Math.max(1900, Math.round(finiteNumber(source.productionYear, 0)))),
        imageUrl: source.imageUrl ? String(source.imageUrl) : null,
        powerStatus: text(source.powerStatus, "Standby", 80) || "Standby",
        loadOutputPercent: Math.round(finiteNumber(source.loadOutputPercent, 0)),
        fuelReservePercent: Math.round(finiteNumber(source.fuelReservePercent, 100)),
        oilPressureBar: String(finiteNumber(source.oilPressureBar, 0)),
        ratingKva: Math.round(finiteNumber(source.ratingKva, 0)),
        telemetryAt: validDate(source.telemetryAt, `telemetryAt for ${assetTag}`),
      };
    });

    const assetTags = new Set<string>();
    for (const asset of preparedAssets) {
      if (assetTags.has(asset.assetTag)) throw new TransferValidationError(`Asset tag ${asset.assetTag} appears more than once in the transfer package.`);
      assetTags.add(asset.assetTag);
    }

    const preparedLogs: any[] = incoming.maintenanceLogs.map((source: any) => {
      const assetTag = text(source?.assetTag, "", 120).toUpperCase();
      if (!assetTag || !assetTags.has(assetTag)) throw new TransferValidationError("Every maintenance record must reference an asset included in this package.");
      const description = text(source.description, "", 20_000);
      if (!description) throw new TransferValidationError(`A maintenance record for ${assetTag} has no description.`);
      const checklistJson = source.checklistJson && typeof source.checklistJson === "object" && !Array.isArray(source.checklistJson) ? source.checklistJson : null;
      return {
        assetTag,
        eventType: text(source.eventType, "Inspection", 120) || "Inspection",
        description,
        runtimeAtEvent: Math.round(finiteNumber(source.runtimeAtEvent, 0)),
        downtimeMinutes: Math.round(finiteNumber(source.downtimeMinutes, 0)),
        partsCost: finiteNumber(source.partsCost, 0).toFixed(2),
        laborCost: finiteNumber(source.laborCost, 0).toFixed(2),
        performedByEmail: text(source.performedByEmail, "", 320).toLowerCase() || null,
        resetService: source.resetService === true,
        checklistJson,
        createdAt: validDate(source.createdAt, `maintenance event for ${assetTag}`) ?? new Date(),
      };
    });

    const sourceSettings = packageSettings(incoming.settings);
    for (const [key, values] of [["asset_types", preparedAssets.map((asset) => asset.assetType)], ["site_locations", preparedAssets.map((asset) => asset.site)]] as const) {
      const present = new Set(sourceSettings[key].map((value) => value.toLowerCase()));
      for (const value of values) {
        if (value && !present.has(value.toLowerCase())) {
          sourceSettings[key].push(value);
          present.add(value.toLowerCase());
        }
      }
    }

    const result = await db.transaction(async (tx) => {
      const existingAssets = await tx.select({ assetTag: assets.assetTag }).from(assets);
      const existingTags = new Set(existingAssets.map((asset) => asset.assetTag.toUpperCase()));
      const newAssets = preparedAssets.filter((asset) => !existingTags.has(asset.assetTag));
      const skippedAssets = preparedAssets.length - newAssets.length;

      const machineRows = await tx.select({ id: machines.id, code: machines.code }).from(machines);
      const machineIdByCode = new Map(machineRows.map((machine) => [machine.code.toUpperCase(), machine.id]));
      const userRows = await tx.select({ id: users.id, email: users.email }).from(users);
      const userIdByEmail = new Map(userRows.map((user) => [user.email.toLowerCase(), user.id]));

      const insertedAssets: Array<{ id: number; assetTag: string }> = [];
      for (let index = 0; index < newAssets.length; index += 500) {
        const batch = newAssets.slice(index, index + 500);
        const inserted = await tx.insert(assets).values(batch.map((asset) => ({
          assetTag: asset.assetTag,
          name: asset.name,
          brand: asset.brand,
          assetType: asset.assetType,
          site: asset.site,
          machineId: asset.linkedMachineCode ? machineIdByCode.get(asset.linkedMachineCode) ?? null : null,
          runtimeHours: asset.runtimeHours,
          serviceIntervalHours: asset.serviceIntervalHours,
          lastServiceHours: asset.lastServiceHours,
          status: asset.status,
          criticality: asset.criticality,
          serialNumber: asset.serialNumber,
          installedAt: asset.installedAt,
          notes: asset.notes,
          series: asset.series,
          productionYear: asset.productionYear,
          imageUrl: asset.imageUrl,
          powerStatus: asset.powerStatus,
          loadOutputPercent: asset.loadOutputPercent,
          fuelReservePercent: asset.fuelReservePercent,
          oilPressureBar: asset.oilPressureBar,
          ratingKva: asset.ratingKva,
          telemetryAt: asset.telemetryAt,
        }))).returning({ id: assets.id, assetTag: assets.assetTag });
        insertedAssets.push(...inserted);
      }
      const importedIdByTag = new Map(insertedAssets.map((asset) => [asset.assetTag.toUpperCase(), asset.id]));
      const importableLogs = preparedLogs.filter((log) => importedIdByTag.has(log.assetTag));
      const unmappedEmails = new Set<string>();
      const logRows = importableLogs.map((log) => {
        const performerId = log.performedByEmail ? userIdByEmail.get(log.performedByEmail) ?? null : null;
        if (log.performedByEmail && performerId === null) unmappedEmails.add(log.performedByEmail);
        return {
          assetId: importedIdByTag.get(log.assetTag)!,
          eventType: log.eventType,
          description: log.description,
          runtimeAtEvent: log.runtimeAtEvent,
          downtimeMinutes: log.downtimeMinutes,
          partsCost: log.partsCost,
          laborCost: log.laborCost,
          performedById: performerId,
          resetService: log.resetService,
          checklistJson: log.checklistJson,
          createdAt: log.createdAt,
        };
      });
      for (let index = 0; index < logRows.length; index += 500) {
        await tx.insert(maintenanceLogs).values(logRows.slice(index, index + 500));
      }

      const missingMachineCodes = Array.from(new Set(newAssets
        .map((asset) => asset.linkedMachineCode)
        .filter((code: string | null): code is string => code !== null && !machineIdByCode.has(code))));

      for (const key of TRANSFER_SETTINGS) {
        const [saved] = await tx.select().from(cmmsSettings).where(eq(cmmsSettings.settingKey, key));
        const defaultList = DEFAULT_SETTINGS[key];
        const target = Array.isArray(saved?.settingValue) ? saved.settingValue as string[] : defaultList;
        const merged = [...target];
        const known = new Set(target.map((item) => String(item).toLowerCase()));
        for (const item of sourceSettings[key]) {
          if (!known.has(item.toLowerCase())) {
            merged.push(item);
            known.add(item.toLowerCase());
          }
        }
        if (merged.length !== target.length || !saved) {
          if (saved) await tx.update(cmmsSettings).set({ settingValue: merged, updatedAt: new Date() }).where(eq(cmmsSettings.settingKey, key));
          else await tx.insert(cmmsSettings).values({ settingKey: key, settingValue: merged });
        }
      }

      return {
        importedAssets: insertedAssets.length,
        skippedExistingAssets: skippedAssets,
        importedMaintenanceLogs: logRows.length,
        skippedLogsForExistingAssets: preparedLogs.length - importableLogs.length,
        assetsWithUnmatchedMachineLinks: missingMachineCodes.length,
        unmatchedMachineCodes: missingMachineCodes,
        maintenanceTechniciansWithoutEmailMatch: Array.from(unmappedEmails),
      };
    });

    return NextResponse.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof TransferValidationError) return responseError(error.message, 400);
    console.error("CMMS transfer import error:", error);
    return responseError(error instanceof Error ? error.message : "Failed to import CMMS transfer package.", 500);
  }
}
