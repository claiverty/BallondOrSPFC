import {
  ConflictException,
  ForbiddenException,
  Inject,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PoolClient } from 'pg';
import { Database } from '../common/database';
import { hiddenDiscordIds } from '../common/domain';
import { DiscordService, memberSnapshot } from '../discord/discord';

export interface HistoricalMember {
  id: string;
  discord_user_id: string;
  username: string;
  display_name: string;
  avatar_url: string | null;
  wins: number;
  is_linked: boolean;
}

@Injectable()
export class MemberAdminService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(DiscordService) private readonly discord: DiscordService,
  ) {}

  async members(): Promise<HistoricalMember[]> {
    return this.db.query<HistoricalMember>(
      `select
        m.id,
        m.discord_user_id,
        m.username,
        m.display_name,
        m.avatar_url,
        count(r.nominee_id) filter (where r.rank=1)::int as wins,
        not starts_with(m.discord_user_id, '92000000000000000') as is_linked
      from awards.members m
      left join awards.result_snapshots r on r.nominee_id=m.id
      group by m.id
      order by is_linked asc, wins desc, m.display_name asc`,
    );
  }

  async refreshAvatars(actor: { id: string; role: string }, ids: string[]) {
    if (actor.role !== 'super_admin')
      throw new ForbiddenException('Somente super_admin pode atualizar as fotos.');
    const members = await this.db.query<{ id: string; discord_user_id: string }>(
      `select id,discord_user_id from awards.members
       where id=any($1::uuid[]) and not starts_with(discord_user_id,'92000000000000000')
         and discord_user_id <> all($2::text[])`,
      [ids, hiddenDiscordIds],
    );
    const photos = await Promise.allSettled(
      members.map(async (member) => {
        const profile = memberSnapshot(await this.discord.member(member.discord_user_id));
        return { ...member, avatar: profile.avatar_url };
      }),
    );
    const updated: string[] = [];
    await this.db.transaction(async (c) => {
      for (const photo of photos) {
        if (photo.status !== 'fulfilled') continue;
        const { id, discord_user_id, avatar } = photo.value;
        const result = await c.query(
          `update awards.members set avatar_url=$3,updated_at=now()
           where id=$1 and discord_user_id=$2 and avatar_url is distinct from $3`,
          [id, discord_user_id, avatar],
        );
        if (result.rowCount) updated.push(id);
      }
      if (updated.length)
        await c.query(
          `insert into awards.audit_logs(actor_id,action,reason,details)
           values($1,'member.avatars_refreshed','Atualização das fotos do Discord',$2)`,
          [actor.id, JSON.stringify({ member_ids: updated })],
        );
    });
    return { updated: updated.length, unavailable: photos.filter((p) => p.status === 'rejected').length };
  }

  async link(
    actor: { id: string; role: string },
    memberId: string,
    discordUserId: string,
    reason: string,
  ) {
    if (actor.role !== 'super_admin')
      throw new ForbiddenException('Somente super_admin pode vincular perfis históricos.');

    const discordMember = memberSnapshot(await this.discord.member(discordUserId));
    return this.db.transaction(async (c) => {
      const member = await this.member(c, memberId);
      const existing = (
        await c.query<{ id: string }>(
          'select id from awards.members where discord_user_id=$1 and id<>$2 for update',
          [discordMember.discord_user_id, memberId],
        )
      ).rows[0];

      if (existing)
        throw new ConflictException(
          'Este perfil do Discord já está vinculado a outro registro. Unifique os registros antes de continuar.',
        );

      await c.query(
        `update awards.members
          set discord_user_id=$2,username=$3,display_name=$4,avatar_url=$5,updated_at=now()
          where id=$1`,
        [
          member.id,
          discordMember.discord_user_id,
          discordMember.username,
          discordMember.display_name,
          discordMember.avatar_url,
        ],
      );
      await c.query(
        `insert into awards.audit_logs(actor_id,action,entity_id,reason,details)
          values($1,$2,$3,$4,$5)`,
        [
          actor.id,
          'member.discord_linked',
          member.id,
          reason,
          JSON.stringify({ previous_discord_user_id: member.discord_user_id }),
        ],
      );
      return { saved: true };
    });
  }

  private async member(c: PoolClient, id: string) {
    const member = (
      await c.query<{ id: string; discord_user_id: string }>(
        'select id,discord_user_id from awards.members where id=$1 for update',
        [id],
      )
    ).rows[0];
    if (!member) throw new NotFoundException('Registro histórico não encontrado.');
    return member;
  }
}
