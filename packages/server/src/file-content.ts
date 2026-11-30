import { dropboxContentFetcher, microsoftOneDriveContentFetcher, notionContentFetcher } from "@karatos/connectors";
import type { FileContentFetcher, FileContentSource } from "@karatos/core";
import { missing, setting, type Env } from "./connector-factory.js";

/**
 * The content fetchers an instance can make: one for each connector
 * FILE_CONTENT_FETCH turns on that has its settings, made from the same
 * settings its connector syncs with, so content is read with the access
 * the connector already holds and nothing more. A connector missing a
 * setting is named with what it lacks, never with values.
 */
export function instanceFileContentFetchers(sources: readonly FileContentSource[], env: Env): { fetchers: FileContentFetcher[]; skipped: { source: FileContentSource; reason: string }[] } {
  const fetchers: FileContentFetcher[] = [];
  const skipped: { source: FileContentSource; reason: string }[] = [];
  const need = (source: FileContentSource, names: string[], make: () => FileContentFetcher) => {
    const lacking = missing(env, names);
    if (lacking.length) {
      skipped.push({ source, reason: `missing ${lacking.join(", ")}` });
      return;
    }
    try {
      fetchers.push(make());
    } catch (error) {
      // The clients check each setting's shape and name the setting, never its value.
      skipped.push({ source, reason: error instanceof Error ? error.message : "its settings aren't in the expected shape" });
    }
  };
  for (const source of new Set(sources)) {
    if (source === "dropbox") {
      need(source, ["DROPBOX_APP_KEY", "DROPBOX_APP_SECRET", "DROPBOX_REFRESH_TOKEN"], () =>
        dropboxContentFetcher({ appKey: setting(env, "DROPBOX_APP_KEY")!, appSecret: setting(env, "DROPBOX_APP_SECRET")!, refreshToken: setting(env, "DROPBOX_REFRESH_TOKEN")! }),
      );
    } else if (source === "microsoft_onedrive") {
      need(source, ["MICROSOFT_TENANT_ID", "MICROSOFT_CLIENT_ID", "MICROSOFT_CLIENT_SECRET", "MICROSOFT_ONEDRIVE_DRIVE_ID"], () =>
        microsoftOneDriveContentFetcher({
          tenantId: setting(env, "MICROSOFT_TENANT_ID")!,
          clientId: setting(env, "MICROSOFT_CLIENT_ID")!,
          clientSecret: setting(env, "MICROSOFT_CLIENT_SECRET")!,
          driveId: setting(env, "MICROSOFT_ONEDRIVE_DRIVE_ID")!,
        }),
      );
    } else {
      need(source, ["NOTION_ACCESS_TOKEN"], () => notionContentFetcher({ token: setting(env, "NOTION_ACCESS_TOKEN")! }));
    }
  }
  return { fetchers, skipped };
}
