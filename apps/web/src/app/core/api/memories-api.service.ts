import { HttpClient } from '@angular/common/http';
import { inject, Injectable } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { InboxSuggestion, MemoryDetail, MemoryQuote, MemorySummary } from './api-models';

/** Raw HTTP calls for the Memory Inbox and memories. */
@Injectable({ providedIn: 'root' })
export class MemoriesApiService {
  private readonly http = inject(HttpClient);

  listInbox(): Promise<{ suggestions: InboxSuggestion[] }> {
    return firstValueFrom(this.http.get<{ suggestions: InboxSuggestion[] }>('/api/v1/inbox'));
  }

  /**
   * Accepts a suggestion into a Memory. Pass `assetIds` to create it from an
   * edited selection (some suggested photos dropped, others added); omit it to
   * take the whole suggestion as-is.
   */
  acceptSuggestion(
    clusterId: string,
    title?: string,
    assetIds?: string[],
  ): Promise<{ memoryId: string }> {
    return firstValueFrom(
      this.http.post<{ memoryId: string }>(`/api/v1/inbox/${clusterId}/accept`, { title, assetIds }),
    );
  }

  dismissSuggestion(clusterId: string): Promise<void> {
    return firstValueFrom(this.http.post<void>(`/api/v1/inbox/${clusterId}/dismiss`, {}));
  }

  dismissAllSuggestions(): Promise<{ dismissed: number }> {
    return firstValueFrom(this.http.post<{ dismissed: number }>('/api/v1/inbox/dismiss-all', {}));
  }

  getSuggestionAssets(clusterId: string): Promise<{ assetIds: string[] }> {
    return firstValueFrom(this.http.get<{ assetIds: string[] }>(`/api/v1/inbox/${clusterId}/assets`));
  }

  deleteMemory(memoryId: string): Promise<void> {
    return firstValueFrom(this.http.delete<void>(`/api/v1/memories/${memoryId}`));
  }

  listMemories(): Promise<{ memories: MemorySummary[] }> {
    return firstValueFrom(this.http.get<{ memories: MemorySummary[] }>('/api/v1/memories'));
  }

  getMemory(memoryId: string): Promise<MemoryDetail> {
    return firstValueFrom(this.http.get<MemoryDetail>(`/api/v1/memories/${memoryId}`));
  }

  updateMemory(memoryId: string, edits: { title?: string; locationLabel?: string }): Promise<void> {
    return firstValueFrom(this.http.patch<void>(`/api/v1/memories/${memoryId}`, edits));
  }

  writeJournal(memoryId: string, bodyMd: string): Promise<void> {
    return firstValueFrom(this.http.put<void>(`/api/v1/memories/${memoryId}/journal`, { bodyMd }));
  }

  /**
   * "That's not them": drops someone from a memory's guest list by detaching
   * the faces that put them there, so they also stop appearing wherever else
   * that face was wrong. Resolves with how many faces moved.
   */
  removePerson(memoryId: string, personId: string): Promise<{ removed: number }> {
    return firstValueFrom(
      this.http.post<{ removed: number }>(
        `/api/v1/memories/${memoryId}/people/${personId}/remove`,
        {},
      ),
    );
  }

  /** Writes one photo's scrapbook caption; empty text clears it. */
  setCaption(memoryId: string, assetId: string, caption: string): Promise<void> {
    return firstValueFrom(
      this.http.patch<void>(`/api/v1/memories/${memoryId}/assets/${assetId}/caption`, { caption }),
    );
  }

  addQuote(
    memoryId: string,
    text: string,
    saidBy: string,
    saidByPersonId?: string,
  ): Promise<{ quote: MemoryQuote }> {
    return firstValueFrom(
      this.http.post<{ quote: MemoryQuote }>(`/api/v1/memories/${memoryId}/quotes`, {
        text,
        saidBy,
        ...(saidByPersonId ? { saidByPersonId } : {}),
      }),
    );
  }

  deleteQuote(memoryId: string, quoteId: string): Promise<void> {
    return firstValueFrom(
      this.http.delete<void>(`/api/v1/memories/${memoryId}/quotes/${quoteId}`),
    );
  }

  /** Takes one photo out of a memory. The photo itself is untouched. */
  removeAsset(memoryId: string, assetId: string): Promise<void> {
    return firstValueFrom(
      this.http.delete<void>(`/api/v1/memories/${memoryId}/assets/${assetId}`),
    );
  }

  /** Attaches photos to an existing memory. */
  addAssets(memoryId: string, assetIds: string[]): Promise<void> {
    return firstValueFrom(
      this.http.post<void>(`/api/v1/memories/${memoryId}/assets`, { assetIds }),
    );
  }

  createMemory(title: string, assetIds: string[]): Promise<{ memoryId: string }> {
    return firstValueFrom(
      this.http.post<{ memoryId: string }>('/api/v1/memories', { title, assetIds }),
    );
  }

  /** Creates a memory from metadata alone (a dated diary entry); photos are added later. */
  createMemoryWithDetails(input: NewMemoryInput): Promise<{ memoryId: string }> {
    return firstValueFrom(this.http.post<{ memoryId: string }>('/api/v1/memories', input));
  }
}

/** What the create form sends: a dated entry with no photos. */
export interface NewMemoryInput {
  title: string;
  startAt: string;
  endAt: string;
  datePrecision: 'day';
  locationLabel?: string;
  journal?: string;
}
