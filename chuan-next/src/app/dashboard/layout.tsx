import "./admin.css";
import DashboardShell from "@/components/dashboard/DashboardShell";

export default function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return (
    <div className="h-screen overflow-hidden bg-white">
      <DashboardShell>{children}</DashboardShell>
    </div>
  );
}
