"use client";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import Image from "next/image";
import type { Appearance } from "@/lib/dashboard-api";

export const defaults: Appearance = {
  logo: "",
  footer: true,
  footer_text: "",
  gradient: "",
};
const Context = createContext<{
  site: Appearance;
  apply: (site: Appearance) => void;
  loaded: boolean;
  error: boolean;
}>({
  site: defaults,
  apply: () => {},
  loaded: false,
  error: false,
});
export const useAppearance = () => useContext(Context);

export default function SiteAppearance({ children }: { children: ReactNode }) {
  const [site, apply] = useState(defaults);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState(false);
  useEffect(() => {
    const ctrl = new AbortController();
    fetch("/api/appearance", { signal: ctrl.signal })
      .then((r) => r.json())
      .then((data) => {
        if (!data.success) throw Error();
        apply({ ...defaults, ...data.appearance });
        setLoaded(true);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) setError(true);
      });
    return () => ctrl.abort();
  }, []);
  useEffect(() => {
    if (!site.logo) return;
    const icon = document.createElement("link");
    icon.rel = "icon";
    icon.href = site.logo;
    document.head.appendChild(icon);
    return () => icon.remove();
  }, [site.logo]);
  return (
    <Context.Provider value={{ site, apply, loaded, error }}>
      {children}
    </Context.Provider>
  );
}

// Only validated color stops may reach a CSS background image.
export function gradientStyles(gradient: string) {
  if (!/^#[a-f0-9]{6}(,#[a-f0-9]{6}){2}$/i.test(gradient)) return {};
  const tints = gradient
    .split(",")
    .map((color, i) => `color-mix(in srgb, ${color} ${4 + i * 2}%, white)`);
  return {
    accent: { backgroundImage: `linear-gradient(to right, ${gradient})` },
    surface: { backgroundImage: `linear-gradient(135deg, ${tints.join(",")})` },
  };
}

export function SiteTitle() {
  const { site } = useAppearance();
  const { accent } = gradientStyles(site.gradient);
  if (!accent) return <>文件快传</>;
  return (
    <span className="inline-block bg-clip-text text-transparent" style={accent}>
      文件快传
    </span>
  );
}

export function SiteLogo({ children }: { children?: ReactNode }) {
  const { site } = useAppearance();
  const [failed, setFailed] = useState("");
  if (!site.logo || site.logo === failed) return <>{children}</>;
  return (
    <Image
      className="site-logo shrink-0 object-contain size-9 rounded-lg"
      unoptimized
      referrerPolicy="no-referrer"
      alt=""
      width={36}
      height={36}
      onError={() => setFailed(site.logo)}
      src={site.logo}
    />
  );
}
export function SiteFooter({ children }: { children: ReactNode }) {
  const { site } = useAppearance();
  if (!site.footer) return null;
  if (site.footer_text)
    return (
      <footer className="site-footer px-5 py-6 whitespace-pre-line break-words text-center text-sm text-slate-500 border-t border-slate-200">
        {site.footer_text}
      </footer>
    );
  return <>{children}</>;
}
