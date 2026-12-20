import { Component, inject, signal } from '@angular/core';
import { FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { Router } from '@angular/router';
import { MemoriesApiService } from '../../core/api/memories-api.service';
import { describeError } from '../../core/describe-error';
import { AppTopbar } from '../../shared/app-topbar';
import { BackButton } from '../../shared/back-button';

/** Today as the YYYY-MM-DD a native date input holds, in the viewer's own zone. */
export function todayInputValue(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/**
 * A date-input value as local noon. Noon keeps the calendar day the same when
 * it is shown in any zone within about twelve hours either side.
 */
export function localNoonIso(dateValue: string): string {
  const [year, month, day] = dateValue.split('-').map(Number);
  return new Date(year, month - 1, day, 12).toISOString();
}

/** Writes a dated memory with no photos (a diary entry); photos can be added later by editing it. */
@Component({
  selector: 'app-memory-create-page',
  imports: [ReactiveFormsModule, AppTopbar, BackButton],
  templateUrl: './memory-create-page.html',
  styleUrl: './memory-create-page.scss',
})
export class MemoryCreatePage {
  private readonly api = inject(MemoriesApiService);
  private readonly router = inject(Router);

  readonly form = inject(FormBuilder).nonNullable.group({
    title: ['', [Validators.required, Validators.maxLength(200), Validators.pattern(/\S/)]],
    date: [todayInputValue(), Validators.required],
    location: ['', Validators.maxLength(200)],
    entry: ['', Validators.maxLength(100_000)],
  });
  readonly isSaving = signal(false);
  readonly error = signal<string | null>(null);

  async save(): Promise<void> {
    if (this.isSaving()) {
      return;
    }
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const { title, date, location, entry } = this.form.getRawValue();
    const startAt = localNoonIso(date);
    this.isSaving.set(true);
    this.error.set(null);
    try {
      const { memoryId } = await this.api.createMemoryWithDetails({
        title: title.trim(),
        startAt,
        endAt: startAt,
        datePrecision: 'day',
        ...(location.trim() ? { locationLabel: location.trim() } : {}),
        ...(entry.trim() ? { journal: entry } : {}),
      });
      await this.router.navigate(['/memories', memoryId]);
    } catch (error) {
      this.error.set(describeError(error, "Couldn't create the memory."));
    } finally {
      this.isSaving.set(false);
    }
  }
}
