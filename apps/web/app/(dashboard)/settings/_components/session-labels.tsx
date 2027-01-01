import { Globe, Laptop, Monitor, Smartphone } from "lucide-react";

export function DeviceIconInline({ ua }: { ua: string | null }) {
  if (!ua) return <Monitor className="h-5 w-5" />;
  if (/iPhone|iPad|iOS/i.test(ua)) return <Smartphone className="h-5 w-5" />;
  if (/Android/i.test(ua)) return <Smartphone className="h-5 w-5" />;
  if (/Macintosh|Mac OS/i.test(ua)) return <Laptop className="h-5 w-5" />;
  if (/Windows/i.test(ua)) return <Monitor className="h-5 w-5" />;
  return <Globe className="h-5 w-5" />;
}

export function formatRelativeTime(iso: string | null | undefined): string {
  if (!iso) return "Never";
  const diff = Date.now() - new Date(iso).getTime();
  const minutes = Math.floor(diff / 60_000);
  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

export function parseBrowserFromUA(ua: string | null): string {
  if (!ua) return "Unknown browser";
  if (/Edg\//i.test(ua)) return "Edge";
  if (/Chrome/i.test(ua) && !/Chromium/i.test(ua)) return "Chrome";
  if (/Firefox/i.test(ua)) return "Firefox";
  if (/Safari/i.test(ua) && !/Chrome/i.test(ua)) return "Safari";
  if (/Opera|OPR/i.test(ua)) return "Opera";
  return "Browser";
}
