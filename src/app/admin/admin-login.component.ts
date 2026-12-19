import {
  ChangeDetectionStrategy,
  Component,
  inject,
  OnInit,
} from "@angular/core";
import { Router } from "@angular/router";
import { AdminService } from "./admin.service";
import { IconComponent } from "../icon/icon.component";

@Component({
  selector: "impostor-admin-login",
  standalone: true,
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <section class="view active admin-login-view">
      <header class="hero">
        <div class="logo"><impostor-icon name="lock" /></div>
        <h1>Admin</h1>
      </header>
      <div class="card form-card">
        <p class="hint" style="text-align: center; margin: 0 0 14px;">
          Iniciando sesión con SSO...
        </p>
        @if (admin.error()) {
          <p class="error-msg">{{ admin.error() }}</p>
        }
        <button
          type="button"
          class="btn primary big"
          (click)="loginWithSso()"
        >
          <impostor-icon name="lock" />
          Entrar con SSO
        </button>
        <button class="btn ghost" (click)="goBack()">Volver al juego</button>
      </div>
    </section>
  `,
  styles: [
    `
      .admin-login-view {
        min-height: 100dvh;
        justify-content: center;
        width: min(100% - 28px, 470px);
        margin: auto;
        padding: 18px 0;
      }
      .error-msg {
        color: var(--pink);
        font-size: 13px;
        text-align: center;
        margin: 8px 0;
        padding: 10px;
        background: #2a1526;
        border: 1px solid #ff6b9680;
        border-radius: 10px;
      }
    `,
  ],
})
export class AdminLoginComponent implements OnInit {
  readonly admin = inject(AdminService);
  readonly router = inject(Router);

  async ngOnInit(): Promise<void> {
    const ok = await this.admin.checkSession(true);
    if (ok) {
      await this.router.navigate(["/admin"]);
    }
  }

  loginWithSso(): void {
    this.admin.startSsoLogin();
  }

  goBack(): void {
    this.router.navigate(["/"]);
  }
}
