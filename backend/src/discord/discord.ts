import { hiddenDiscordIds } from '../common/domain';
import {
  Controller,
  ForbiddenException,
  Get,
  Inject,
  Injectable,
  Module,
  NotFoundException,
  Query,
  ServiceUnavailableException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { z } from 'zod';
import { RulesSchema, snowflake, Nominee } from '@awards/contracts';
import { env } from '../common/env';
import { AuthGuard } from '../auth/auth';
import { ZodPipe } from '../common/validation';
const MemberSchema = z.object({
  user: z.object({
    id: snowflake,
    username: z.string(),
    global_name: z.string().nullable().optional(),
    avatar: z.string().nullable().optional(),
    bot: z.boolean().optional(),
  }),
  nick: z.string().nullable().optional(),
  roles: z.array(z.string()),
  joined_at: z.iso.datetime({ offset: true }).nullable(),
  pending: z.boolean().optional(),
});
export type GuildMember = z.infer<typeof MemberSchema>;
export class DiscordMemberNotFoundException extends NotFoundException {
  constructor() {
    super('O membro não foi encontrado no servidor.');
  }
}
export function validateEligibility(
  member: GuildMember,
  rules: z.output<typeof RulesSchema>,
  now = Date.now(),
) {
  if (member.user.bot || member.pending)
    throw new ForbiddenException('Este membro não é elegível.');
  if (rules.blacklisted_discord_ids.includes(member.user.id))
    throw new ForbiddenException('Este membro não é elegível nesta categoria.');
  if (
    rules.required_role_ids.length &&
    !rules.required_role_ids.some((r) => member.roles.includes(r))
  )
    throw new ForbiddenException('O membro não possui o cargo exigido.');
  if (
    rules.min_membership_days &&
    (!member.joined_at || now - Date.parse(member.joined_at) < rules.min_membership_days * 86400000)
  )
    throw new ForbiddenException('O membro ainda não possui o tempo mínimo no servidor.');
}
export function memberSnapshot(m: GuildMember): Omit<Nominee, 'id'> {
  return {
    discord_user_id: m.user.id,
    username: m.user.username,
    display_name: m.nick ?? m.user.global_name ?? m.user.username,
    avatar_url: avatarUrl(m.user),
  };
}
function avatarUrl(user: GuildMember['user']) {
  return user.avatar
    ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.webp?size=256`
    : null;
}
@Injectable()
export class DiscordService {
  private cooldown = 0;
  private cache = new Map<string, { until: number; value: unknown }>();
  private async request(path: string): Promise<unknown> {
    if (Date.now() < this.cooldown)
      throw new ServiceUnavailableException('O Discord está ocupado. Aguarde alguns segundos.');
    const response = await fetch(
      `https://discord.com/api/v10${path}`,
      {
        headers: { Authorization: `Bot ${env().DISCORD_BOT_TOKEN}` },
        signal: AbortSignal.timeout(8000),
      },
    ).catch(() => {
      throw new ServiceUnavailableException('Não foi possível consultar o Discord.');
    });
    if (response.status === 404) {
      const body = (await response.json().catch(() => null)) as { code?: number } | null;
      if (body?.code === 10007 && /\/members\/\d+$/.test(path))
        throw new DiscordMemberNotFoundException();
      if (body?.code === 10013) throw new NotFoundException('Conta do Discord indisponível.');
      throw new ServiceUnavailableException(
        'O bot do Discord ainda não está conectado ao servidor configurado.',
      );
    }
    if (response.status === 429) {
      const body = (await response.json()) as { retry_after?: number };
      this.cooldown = Date.now() + Math.max(1, body.retry_after ?? 5) * 1000;
      throw new ServiceUnavailableException(
        'Limite de consultas do Discord. Tente novamente em instantes.',
      );
    }
    if (!response.ok)
      throw new ServiceUnavailableException('A consulta ao Discord está indisponível.');
    return response.json();
  }
  async member(id: string) {
    return MemberSchema.parse(
      await this.request(`/guilds/${env().DISCORD_GUILD_ID}/members/${snowflake.parse(id)}`),
    );
  }
  async userAvatar(id: string) {
    const user = MemberSchema.shape.user.parse(await this.request(`/users/${snowflake.parse(id)}`));
    return avatarUrl(user);
  }
  async eligible(id: string, rules?: z.output<typeof RulesSchema>): Promise<GuildMember> {
    const m = await this.member(id);
    validateEligibility(m, RulesSchema.parse(rules ?? {}));
    return m;
  }
  async search(q: string) {
    const normalized = q.trim().replace(/^@+/, '');
    const key = normalized.toLowerCase();
    const cached = this.cache.get(key);
    if (cached && cached.until > Date.now()) return cached.value as Omit<Nominee, 'id'>[];
    const members = z
      .array(MemberSchema)
      .parse(
        await this.request(
          `/guilds/${env().DISCORD_GUILD_ID}/members/search?query=${encodeURIComponent(normalized)}&limit=8`,
        ),
      );
    const value = members
      .filter((m) => !m.user.bot && !m.pending && !hiddenDiscordIds.includes(m.user.id))
      .map(memberSnapshot);
    if (this.cache.size >= 100) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(key, { until: Date.now() + 15000, value });
    return value;
  }
}
@ApiTags('Discord')
@ApiBearerAuth()
@Controller('discord')
@UseGuards(AuthGuard)
class DiscordController {
  constructor(@Inject(DiscordService) private readonly discord: DiscordService) {}
  @Get('members/search') search(
    @Query('q', new ZodPipe(z.string().trim().min(2).max(32))) q: string,
  ) {
    return this.discord.search(q);
  }
}
@Module({
  providers: [DiscordService],
  controllers: [DiscordController],
  exports: [DiscordService],
})
export class DiscordModule {}
