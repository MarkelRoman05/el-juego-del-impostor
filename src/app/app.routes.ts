import { Routes } from "@angular/router";
import { AdminLoginComponent } from "./admin/admin-login.component";
import { AdminPanelComponent } from "./admin/admin-panel.component";

export const routes: Routes = [
  { path: "admin/login", component: AdminLoginComponent },
  { path: "admin", component: AdminPanelComponent },
];
